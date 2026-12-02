import {
  normalizeOperations,
  operationSchema,
  parseResourcePattern,
  type Operation,
} from '@meitheal/policy';
import { z } from 'zod';
import { ManifestAuthoringError } from './errors.js';
import { MAX_GRANTS } from './limits.js';

/**
 * App-requested grant (not yet owner-approved).
 * Uses @meitheal/policy resource patterns and closed operation set.
 */
export interface ManifestGrantRequest {
  readonly resource: string;
  readonly operations: readonly Operation[];
  /** `null` / omitted = all fields; otherwise an explicit allow-list of field IDs. */
  readonly fields?: readonly string[] | null;
}

export const manifestGrantRequestSchema = z
  .object({
    resource: z.string().min(1).max(258),
    operations: z.array(operationSchema).min(1).max(6),
    fields: z.array(z.string().min(1).max(128)).min(1).max(512).nullable().optional(),
  })
  .strict();

export function parseManifestGrant(input: unknown, path: string): ManifestGrantRequest {
  const parsed = manifestGrantRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new ManifestAuthoringError(
      `invalid grant: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      path,
    );
  }
  if (!parseResourcePattern(parsed.data.resource)) {
    throw new ManifestAuthoringError(
      `invalid resource pattern "${parsed.data.resource}"`,
      `${path}.resource`,
    );
  }
  const operations = normalizeOperations(parsed.data.operations);
  const grant: ManifestGrantRequest = {
    resource: parsed.data.resource,
    operations,
  };
  if (parsed.data.fields !== undefined) {
    return { ...grant, fields: parsed.data.fields };
  }
  return grant;
}

export function parseManifestGrants(input: unknown, path: string): readonly ManifestGrantRequest[] {
  if (!Array.isArray(input)) {
    throw new ManifestAuthoringError('grants must be an array', path);
  }
  if (input.length > MAX_GRANTS) {
    throw new ManifestAuthoringError(`grants exceed limit of ${MAX_GRANTS}`, path);
  }
  return input.map((g, i) => parseManifestGrant(g, `${path}[${i}]`));
}

/** True if every operation on `needed` is covered by some grant in `have` for a matching resource. */
export function grantsCover(
  have: readonly ManifestGrantRequest[],
  needed: readonly ManifestGrantRequest[],
): boolean {
  for (const n of needed) {
    const ops = new Set(n.operations);
    for (const h of have) {
      if (h.resource !== n.resource) continue;
      for (const op of h.operations) ops.delete(op);
    }
    if (ops.size > 0) return false;
  }
  return true;
}

function grantKey(g: ManifestGrantRequest): string {
  const fields = g.fields === undefined || g.fields === null ? null : [...g.fields].sort();
  return `${g.resource}\u0000${JSON.stringify(fields)}`;
}

/**
 * Union grant lists, merging operations for the same `resource` + field allow-list.
 * Order is stable (first occurrence wins position); entries that need no merge are returned as-is.
 */
export function unionGrants(
  ...lists: readonly (readonly ManifestGrantRequest[] | undefined)[]
): readonly ManifestGrantRequest[] {
  const order: string[] = [];
  const byKey = new Map<string, ManifestGrantRequest>();
  for (const list of lists) {
    if (list === undefined) continue;
    for (const g of list) {
      const key = grantKey(g);
      const existing = byKey.get(key);
      if (existing === undefined) {
        order.push(key);
        byKey.set(key, g);
        continue;
      }
      const missing = g.operations.filter((op) => !existing.operations.includes(op));
      if (missing.length === 0) continue;
      byKey.set(key, {
        ...existing,
        operations: normalizeOperations([...existing.operations, ...missing]),
      });
    }
  }
  return order.map((k) => byKey.get(k)!);
}

export interface DeriveRequestedGrantsInput {
  /** `access.grants` of every function (flattened). */
  readonly functionGrants: readonly ManifestGrantRequest[];
  readonly functionIds: readonly string[];
  /** Declared view ids (each needs `interface/<viewId>` read). */
  readonly viewIds: readonly string[];
  /** Explicit app-level grants (kept; unioned). */
  readonly existing?: readonly ManifestGrantRequest[];
}

/**
 * Derive the app-level requested grants (ADR-0013):
 * explicit grants ∪ every function's access grants ∪ `function/<id>:invoke` ∪ `interface/<viewId>:read`.
 * Requested grants are still subject to owner approval at install.
 */
export function deriveRequestedGrants(
  input: DeriveRequestedGrantsInput,
): readonly ManifestGrantRequest[] {
  const invoke = [...new Set(input.functionIds)]
    .sort()
    .map((id): ManifestGrantRequest => ({ resource: `function/${id}`, operations: ['invoke'] }));
  const read = [...new Set(input.viewIds)]
    .sort()
    .map((id): ManifestGrantRequest => ({ resource: `interface/${id}`, operations: ['read'] }));
  return unionGrants(input.existing, input.functionGrants, invoke, read);
}
