import {
  PlatformError,
  canonicalize,
  digestJson,
  type Digest,
  type JsonValue,
} from '@meitheal/contracts';
import { z } from 'zod';
import { fieldIdSchema, tableIdSchema, type FieldId, type TableId } from './ids.js';
import { CURSOR_VERSION, MAX_CURSOR_LENGTH, MAX_ORDERINGS } from './limits.js';
import { wireLiteralSchema, type WireLiteral } from './literals.js';
import { decodeUtf8Base64Url, encodeUtf8Base64Url } from './base64url.js';
import type { NormalizedOrderByItem } from './ordering.js';
import type { Filter } from './filter.js';
import { queryDigest } from './digest.js';

/**
 * Opaque cursor payload. Bound to exact (table, filter digest, ordering digest)
 * so it cannot be replayed against a different query. Tamper detection via
 * embedded sha256 digest of the canonical payload body.
 */
export type CursorKeyValue = {
  field: FieldId;
  /** Sort-key value at the cursor boundary; null means SQL NULL. */
  value: WireLiteral | { type: 'null' };
};

export type CursorPayloadBody = {
  v: typeof CURSOR_VERSION;
  table: TableId;
  /** Digest of the filter AST (or null digest sentinel when no filter). */
  filterDigest: Digest;
  /** Digest of the normalized ordering list. */
  orderDigest: Digest;
  keys: CursorKeyValue[];
};

export type CursorPayload = {
  body: CursorPayloadBody;
  /** sha256 of canonicalize(body) — rejects tampering. */
  digest: Digest;
};

const cursorKeySchema = z
  .object({
    field: fieldIdSchema,
    value: wireLiteralSchema,
  })
  .strict();

const cursorBodySchema = z
  .object({
    v: z.literal(CURSOR_VERSION),
    table: tableIdSchema,
    filterDigest: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .brand<'Digest'>(),
    orderDigest: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .brand<'Digest'>(),
    keys: z
      .array(cursorKeySchema)
      .min(1)
      .max(MAX_ORDERINGS + 8),
  })
  .strict();

const EMPTY_FILTER_SENTINEL = { empty: true } as const;

export async function digestFilter(filter: Filter | undefined): Promise<Digest> {
  if (filter === undefined) return digestJson(EMPTY_FILTER_SENTINEL);
  return queryDigest(filter);
}

export async function digestOrdering(orderBy: readonly NormalizedOrderByItem[]): Promise<Digest> {
  return digestJson(orderBy);
}

export type EncodeCursorInput = {
  table: TableId;
  filter?: Filter | undefined;
  orderBy: readonly NormalizedOrderByItem[];
  keys: CursorKeyValue[];
};

/** Encode an opaque cursor (base64url of canonical JSON). */
export async function encodeCursor(input: EncodeCursorInput): Promise<string> {
  const body: CursorPayloadBody = {
    v: CURSOR_VERSION,
    table: input.table,
    filterDigest: await digestFilter(input.filter),
    orderDigest: await digestOrdering(input.orderBy),
    keys: input.keys,
  };
  const digest = await digestJson(body);
  const payload: CursorPayload = { body, digest };
  const encoded = encodeUtf8Base64Url(canonicalize(payload as unknown as JsonValue));
  if (encoded.length > MAX_CURSOR_LENGTH) {
    throw new PlatformError('VALIDATION_FAILED', 'Encoded cursor exceeds maximum length');
  }
  return encoded;
}

export type CursorBinding = {
  table: TableId;
  filter?: Filter | undefined;
  orderBy: readonly NormalizedOrderByItem[];
};

/**
 * Decode and verify a cursor. Rejects tampered, stale-version, or
 * replay-against-other-query cursors with INVALID_REQUEST.
 */
export async function decodeCursor(
  cursor: string,
  binding: CursorBinding,
): Promise<CursorPayloadBody> {
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH) {
    throw new PlatformError('INVALID_REQUEST', 'Cursor length is invalid');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8Base64Url(cursor)) as unknown;
  } catch (cause) {
    throw new PlatformError('INVALID_REQUEST', 'Cursor is malformed', { cause });
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PlatformError('INVALID_REQUEST', 'Cursor payload must be an object');
  }

  const record = parsed as Record<string, unknown>;
  const bodyRaw = record['body'];
  const digestRaw = record['digest'];
  if (typeof digestRaw !== 'string') {
    throw new PlatformError('INVALID_REQUEST', 'Cursor digest missing');
  }

  const bodyResult = cursorBodySchema.safeParse(bodyRaw);
  if (!bodyResult.success) {
    throw new PlatformError('INVALID_REQUEST', 'Cursor body is invalid', {
      details: { issues: bodyResult.error.issues.map((i) => i.message) },
    });
  }
  const body = bodyResult.data;

  const expectedDigest = await digestJson(body);
  if (digestRaw !== expectedDigest) {
    throw new PlatformError('INVALID_REQUEST', 'Cursor digest mismatch (tampered or corrupt)');
  }

  if (body.table !== binding.table) {
    throw new PlatformError('INVALID_REQUEST', 'Cursor table does not match query');
  }

  const filterDigest = await digestFilter(binding.filter);
  if (body.filterDigest !== filterDigest) {
    throw new PlatformError('INVALID_REQUEST', 'Cursor filter does not match query');
  }

  const orderDigest = await digestOrdering(binding.orderBy);
  if (body.orderDigest !== orderDigest) {
    throw new PlatformError('INVALID_REQUEST', 'Cursor ordering does not match query');
  }

  return body;
}
