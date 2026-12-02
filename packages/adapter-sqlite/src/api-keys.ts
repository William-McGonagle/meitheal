import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, newId } from '@meitheal/contracts';
import { transaction } from './driver.js';
import { createGrant } from './grants.js';
import type { Clock } from './identity.js';

/**
 * Control-plane API keys (ADR-0013 §6). A key authenticates a non-human caller as a `service` principal.
 * Only the SHA-256 of the full secret is stored; the secret is returned exactly once by `createApiKey`.
 * Identity is derived from the key at the trusted boundary — the app never sees or chooses it.
 * Default deny: a key with no matching scope entry authorizes nothing.
 */

const systemClock: Clock = { now: () => new Date() };
const iso = (d: Date): string => d.toISOString();

/** Secret wire format: `pak_` + 43 base64url characters (32 random bytes). */
export const API_KEY_SECRET_PATTERN = /^pak_[A-Za-z0-9_-]{43}$/;
export const API_KEY_PREFIX_LENGTH = 8;
/** `*` or a dotted lowercase slug (same grammar as manifest route/function ids). */
const SCOPE_ID_PATTERN = /^(\*|[a-z][a-z0-9-]{0,63}(\.[a-z][a-z0-9-]{0,63}){0,7})$/;
const MAX_SCOPE_ENTRIES = 64;
const MAX_NAME_LENGTH = 100;

export interface ApiKeyScopes {
  /** HTTP route ids (`manifest.httpRoutes[].id`) or `*`. */
  readonly routes: readonly string[];
  /** Function contract ids or `*` (a function scope also needs a service grant to be invocable). */
  readonly functions: readonly string[];
}

/** Public view of a key. Never contains the secret or its hash. */
export interface ApiKeyRecord {
  readonly id: string;
  readonly appId: string;
  readonly name: string;
  /** First 8 characters of the secret body, for display (`pak_<keyPrefix>…`). */
  readonly keyPrefix: string;
  readonly principalId: string;
  readonly scopes: ApiKeyScopes;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
  readonly expiresAt: string | null;
}

export interface CreateApiKeyInput {
  readonly appId: string;
  readonly name: string;
  readonly scopes: {
    readonly routes?: readonly string[] | undefined;
    readonly functions?: readonly string[] | undefined;
  };
  readonly createdBy: string;
  readonly expiresAt?: string | undefined;
  readonly clock?: Clock | undefined;
}

export interface CreatedApiKey {
  readonly record: ApiKeyRecord;
  /** Full secret. Returned once; only its hash is persisted. */
  readonly secret: string;
}

export interface VerifiedApiKey {
  readonly record: ApiKeyRecord;
  readonly principal: { readonly id: string; readonly kind: 'service'; readonly name: string };
}

interface ApiKeyRow {
  id: string;
  app_id: string;
  name: string;
  key_prefix: string;
  principal_id: string;
  scopes_json: string;
  created_at: string;
  created_by: string;
  last_used_at: string | null;
  revoked_at: string | null;
  expires_at: string | null;
}

const COLUMNS = `id, app_id, name, key_prefix, principal_id, scopes_json, created_at, created_by,
  last_used_at, revoked_at, expires_at`;

export function hashApiKeySecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function parseScopes(text: string): ApiKeyScopes {
  try {
    const raw = JSON.parse(text) as { routes?: unknown; functions?: unknown };
    const list = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    return { routes: list(raw.routes), functions: list(raw.functions) };
  } catch {
    // Malformed scopes authorize nothing (fail closed).
    return { routes: [], functions: [] };
  }
}

function toRecord(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    appId: row.app_id,
    name: row.name,
    keyPrefix: row.key_prefix,
    principalId: row.principal_id,
    scopes: parseScopes(row.scopes_json),
    createdAt: row.created_at,
    createdBy: row.created_by,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    expiresAt: row.expires_at,
  };
}

function normalizeScopeList(label: string, input: readonly string[] | undefined): string[] {
  const list = [...new Set(input ?? [])];
  if (list.length > MAX_SCOPE_ENTRIES) {
    throw new PlatformError('VALIDATION_FAILED', `Too many ${label} scope entries`);
  }
  for (const entry of list) {
    if (!SCOPE_ID_PATTERN.test(entry)) {
      throw new PlatformError('VALIDATION_FAILED', `Invalid ${label} scope entry`);
    }
  }
  return list.sort();
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/**
 * Mint a key. Creates a `service` principal and, for each explicit function scope id, a service grant
 * `function/<id>` [invoke] so the scope is enforceable by the policy engine (wildcard `*` creates no grant).
 */
export function createApiKey(db: DatabaseSync, input: CreateApiKeyInput): CreatedApiKey {
  const clock = input.clock ?? systemClock;
  const appId = input.appId.trim();
  if (appId.length < 1 || appId.length > 128 || hasControlChars(appId)) {
    throw new PlatformError('VALIDATION_FAILED', 'appId must be 1-128 printable characters');
  }
  const name = input.name.trim();
  if (name.length < 1 || name.length > MAX_NAME_LENGTH || hasControlChars(name)) {
    throw new PlatformError('VALIDATION_FAILED', 'name must be 1-100 printable characters');
  }
  const scopes: ApiKeyScopes = {
    routes: normalizeScopeList('route', input.scopes.routes),
    functions: normalizeScopeList('function', input.scopes.functions),
  };
  if (scopes.routes.length + scopes.functions.length === 0) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      'At least one route or function scope is required',
    );
  }
  const now = clock.now();
  let expiresAt: string | null = null;
  if (input.expiresAt !== undefined) {
    const parsed = new Date(input.expiresAt);
    if (Number.isNaN(parsed.getTime()) || iso(parsed) !== input.expiresAt) {
      throw new PlatformError('VALIDATION_FAILED', 'expiresAt must be an ISO-8601 UTC timestamp');
    }
    if (parsed.getTime() <= now.getTime()) {
      throw new PlatformError('VALIDATION_FAILED', 'expiresAt must be in the future');
    }
    expiresAt = input.expiresAt;
  }
  if (input.createdBy.length < 1 || input.createdBy.length > 128) {
    throw new PlatformError('VALIDATION_FAILED', 'createdBy must be 1-128 characters');
  }

  const body = randomBytes(32).toString('base64url');
  const secret = `pak_${body}`;
  const id = `key_${randomBytes(12).toString('hex')}`;
  const principalId = newId('svc');
  const createdAt = iso(now);

  transaction(db, () => {
    db.prepare(
      `INSERT INTO principals (id, kind, name, created_at, disabled_at)
       VALUES (?, 'service', ?, ?, NULL)`,
    ).run(principalId, `api-key:${appId}:${name}`.slice(0, 256), createdAt);
    db.prepare(
      `INSERT INTO api_keys
         (id, app_id, name, key_prefix, key_hash, principal_id, scopes_json, created_at, created_by,
          last_used_at, revoked_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    ).run(
      id,
      appId,
      name,
      body.slice(0, API_KEY_PREFIX_LENGTH),
      hashApiKeySecret(secret),
      principalId,
      JSON.stringify(scopes),
      createdAt,
      input.createdBy,
      expiresAt,
    );
    for (const fnId of scopes.functions) {
      if (fnId === '*') continue;
      createGrant(db, {
        subjectKind: 'service',
        subjectId: principalId,
        resource: `function/${fnId}`,
        operations: ['invoke'],
        createdBy: input.createdBy,
        clock,
      });
    }
  });

  const row = db
    .prepare(`SELECT ${COLUMNS} FROM api_keys WHERE id = ?`)
    .get(id) as unknown as ApiKeyRow;
  return { record: toRecord(row), secret };
}

/**
 * Resolve a presented secret to an active key + principal, or `null` (malformed, unknown, revoked, expired,
 * or principal disabled). Never throws for bad credentials and never reveals which check failed.
 */
export function verifyApiKey(
  db: DatabaseSync,
  secret: string,
  options: { clock?: Clock } = {},
): VerifiedApiKey | null {
  if (typeof secret !== 'string' || !API_KEY_SECRET_PATTERN.test(secret)) return null;
  const row = db
    .prepare(
      `SELECT k.id, k.app_id, k.name, k.key_prefix, k.principal_id, k.scopes_json, k.created_at,
              k.created_by, k.last_used_at, k.revoked_at, k.expires_at,
              p.name AS principal_name, p.kind AS principal_kind, p.disabled_at AS principal_disabled_at
       FROM api_keys k JOIN principals p ON p.id = k.principal_id
       WHERE k.key_hash = ? AND k.revoked_at IS NULL`,
    )
    .get(hashApiKeySecret(secret)) as
    | (ApiKeyRow & {
        principal_name: string;
        principal_kind: string;
        principal_disabled_at: string | null;
      })
    | undefined;
  if (!row) return null;
  if (row.principal_kind !== 'service' || row.principal_disabled_at !== null) return null;
  const now = (options.clock ?? systemClock).now().toISOString();
  if (row.expires_at !== null && row.expires_at <= now) return null;
  return {
    record: toRecord(row),
    principal: { id: row.principal_id, kind: 'service', name: row.principal_name },
  };
}

export function getApiKey(db: DatabaseSync, id: string): ApiKeyRecord | undefined {
  const row = db.prepare(`SELECT ${COLUMNS} FROM api_keys WHERE id = ?`).get(id) as
    ApiKeyRow | undefined;
  return row ? toRecord(row) : undefined;
}

/** Keys for an app, newest first (revoked keys included so history stays visible). */
export function listApiKeys(db: DatabaseSync, appId: string): ApiKeyRecord[] {
  const rows = db
    .prepare(
      `SELECT ${COLUMNS} FROM api_keys WHERE app_id = ? ORDER BY created_at DESC, rowid DESC`,
    )
    .all(appId) as unknown as ApiKeyRow[];
  return rows.map(toRecord);
}

/**
 * Revoke a key: marks it revoked, disables its service principal and revokes the service grants minted for
 * it. Idempotent; unknown ids are NOT_FOUND.
 */
export function revokeApiKey(
  db: DatabaseSync,
  id: string,
  clock: Clock = systemClock,
): ApiKeyRecord {
  const row = db.prepare(`SELECT ${COLUMNS} FROM api_keys WHERE id = ?`).get(id) as
    ApiKeyRow | undefined;
  if (!row) throw new PlatformError('NOT_FOUND', 'Unknown API key');
  if (row.revoked_at === null) {
    const at = iso(clock.now());
    transaction(db, () => {
      db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(
        at,
        id,
      );
      db.prepare('UPDATE principals SET disabled_at = ? WHERE id = ? AND disabled_at IS NULL').run(
        at,
        row.principal_id,
      );
      db.prepare(
        `UPDATE grants SET revoked_at = ?
         WHERE subject_kind = 'service' AND subject_id = ? AND revoked_at IS NULL`,
      ).run(at, row.principal_id);
    });
  }
  return toRecord(
    db.prepare(`SELECT ${COLUMNS} FROM api_keys WHERE id = ?`).get(id) as unknown as ApiKeyRow,
  );
}

/**
 * Record a use. `minIntervalMs` throttles writes so hot keys do not write on every request
 * (0 = always write). Returns whether a row was updated.
 */
export function touchLastUsed(
  db: DatabaseSync,
  id: string,
  options: { clock?: Clock; minIntervalMs?: number } = {},
): boolean {
  const now = (options.clock ?? systemClock).now();
  const cutoff = iso(new Date(now.getTime() - (options.minIntervalMs ?? 0)));
  const result = db
    .prepare(
      `UPDATE api_keys SET last_used_at = ?
       WHERE id = ? AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at <= ?)`,
    )
    .run(iso(now), id, cutoff);
  return Number(result.changes) > 0;
}

/** Whether a verified key's scope allows an HTTP route id. */
export function apiKeyAllowsRoute(scopes: ApiKeyScopes, routeId: string): boolean {
  return scopes.routes.includes('*') || scopes.routes.includes(routeId);
}

/** Whether a verified key's scope allows a function contract id. */
export function apiKeyAllowsFunction(scopes: ApiKeyScopes, functionId: string): boolean {
  return scopes.functions.includes('*') || scopes.functions.includes(functionId);
}
