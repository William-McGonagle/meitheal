/**
 * Durable function-invocation idempotency store (control DB).
 * Production path only — no in-memory substitute. Test doubles live in the runner as createInProcess*.
 */

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, canonicalize, isJsonValue, type JsonValue } from '@meitheal/contracts';
import { transaction } from './driver.js';

export const FUNCTION_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_FUNCTION_IDEMPOTENCY_KEY_BYTES = 256;
export const MAX_FUNCTION_IDEMPOTENCY_RESULT_BYTES = 256 * 1024;

export type FunctionIdempotencyActorKind = 'user' | 'service' | 'system';
export type FunctionIdempotencyStatus = 'in_progress' | 'completed' | 'failed_ambiguous';

export interface FunctionIdempotencyScope {
  readonly installationId: string;
  readonly functionId: string;
  readonly version: string;
  readonly actorKind: FunctionIdempotencyActorKind;
  readonly actorId: string;
}

export type FunctionIdempotencyBegin =
  { readonly kind: 'proceed' } | { readonly kind: 'replay'; readonly output: JsonValue };

export interface FunctionIdempotencyStore {
  inputDigest(input: JsonValue): string;
  /** Purge expired rows and mark leftover in_progress as failed_ambiguous (crash recovery). */
  maintain(): void;
  begin(
    scope: FunctionIdempotencyScope,
    key: string,
    inputDigest: string,
  ): FunctionIdempotencyBegin;
  complete(
    scope: FunctionIdempotencyScope,
    key: string,
    inputDigest: string,
    output: JsonValue,
  ): void;
  /** Drop an in_progress claim after a known same-process failure (allows retry with same key). */
  release(scope: FunctionIdempotencyScope, key: string): void;
}

const iso = (d: Date): string => d.toISOString();

function assertKey(key: string): void {
  if (typeof key !== 'string' || key.length < 1) {
    throw new PlatformError('INVALID_REQUEST', 'Idempotency key is required');
  }
  if (Buffer.byteLength(key, 'utf8') > MAX_FUNCTION_IDEMPOTENCY_KEY_BYTES) {
    throw new PlatformError('INVALID_REQUEST', 'Idempotency key too long');
  }
}

function assertDigest(digest: string): void {
  if (!digest.startsWith('sha256:') || digest.length < 15) {
    throw new PlatformError('INTERNAL', 'Invalid idempotency input digest');
  }
}

function assertBoundedResult(output: JsonValue): string {
  const json = canonicalize(output);
  if (Buffer.byteLength(json, 'utf8') > MAX_FUNCTION_IDEMPOTENCY_RESULT_BYTES) {
    throw new PlatformError('RESOURCE_EXHAUSTED', 'Idempotent result exceeds storage bound', {
      details: { limit: MAX_FUNCTION_IDEMPOTENCY_RESULT_BYTES },
    });
  }
  return json;
}

interface Row {
  input_digest: string;
  status: FunctionIdempotencyStatus;
  result_json: string | null;
  error_code: string | null;
  expires_at: string;
}

function scopeParams(
  scope: FunctionIdempotencyScope,
): readonly [string, string, string, string, string] {
  return [scope.installationId, scope.functionId, scope.version, scope.actorKind, scope.actorId];
}

function ambiguousError(correlationHint?: string): PlatformError {
  return new PlatformError(
    'CONFLICT',
    'A previous invocation with this idempotency key may have already taken effect; use a new key to retry',
    {
      retryable: false,
      details: {
        reason: 'idempotency_ambiguous',
        ...(correlationHint !== undefined ? { hint: correlationHint } : {}),
      },
    },
  );
}

export function createFunctionIdempotencyStore(
  db: DatabaseSync,
  options: { readonly clock?: () => Date; readonly ttlMs?: number } = {},
): FunctionIdempotencyStore {
  const clock = options.clock ?? (() => new Date());
  const ttlMs = options.ttlMs ?? FUNCTION_IDEMPOTENCY_TTL_MS;

  const purgeExpired = (nowIso: string): void => {
    db.prepare(`DELETE FROM function_idempotency WHERE expires_at < ?`).run(nowIso);
  };

  const markStaleInProgress = (): void => {
    db.prepare(
      `UPDATE function_idempotency
       SET status = 'failed_ambiguous',
           result_json = NULL,
           error_code = 'AMBIGUOUS_INVOCATION'
       WHERE status = 'in_progress'`,
    ).run();
  };

  const read = (scope: FunctionIdempotencyScope, key: string): Row | undefined => {
    return db
      .prepare(
        `SELECT input_digest, status, result_json, error_code, expires_at
         FROM function_idempotency
         WHERE installation_id = ? AND function_id = ? AND function_version = ?
           AND actor_kind = ? AND actor_id = ? AND idempotency_key = ?`,
      )
      .get(...scopeParams(scope), key) as Row | undefined;
  };

  return {
    inputDigest(input) {
      return `sha256:${createHash('sha256').update(canonicalize(input)).digest('hex')}`;
    },

    maintain() {
      const nowIso = iso(clock());
      transaction(db, () => {
        purgeExpired(nowIso);
        markStaleInProgress();
      });
    },

    begin(scope, key, inputDigest) {
      assertKey(key);
      assertDigest(inputDigest);
      const now = clock();
      const nowIso = iso(now);
      const expiresAt = iso(new Date(now.getTime() + ttlMs));

      return transaction(db, () => {
        purgeExpired(nowIso);
        const existing = read(scope, key);
        if (!existing) {
          db.prepare(
            `INSERT INTO function_idempotency (
               installation_id, function_id, function_version, actor_kind, actor_id,
               idempotency_key, input_digest, status, result_json, error_code, created_at, expires_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 'in_progress', NULL, NULL, ?, ?)`,
          ).run(...scopeParams(scope), key, inputDigest, nowIso, expiresAt);
          return { kind: 'proceed' } as const;
        }

        if (existing.expires_at < nowIso) {
          db.prepare(
            `DELETE FROM function_idempotency
             WHERE installation_id = ? AND function_id = ? AND function_version = ?
               AND actor_kind = ? AND actor_id = ? AND idempotency_key = ?`,
          ).run(...scopeParams(scope), key);
          db.prepare(
            `INSERT INTO function_idempotency (
               installation_id, function_id, function_version, actor_kind, actor_id,
               idempotency_key, input_digest, status, result_json, error_code, created_at, expires_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 'in_progress', NULL, NULL, ?, ?)`,
          ).run(...scopeParams(scope), key, inputDigest, nowIso, expiresAt);
          return { kind: 'proceed' } as const;
        }

        // Ambiguous keys are poisoned regardless of digest — never auto-retry.
        if (existing.status === 'failed_ambiguous') {
          throw ambiguousError();
        }

        if (existing.input_digest !== inputDigest) {
          throw new PlatformError('CONFLICT', 'Idempotency key was reused with a different input', {
            retryable: false,
            details: { reason: 'idempotency_digest_mismatch' },
          });
        }

        if (existing.status === 'completed') {
          if (existing.result_json === null) {
            throw new PlatformError('INTERNAL', 'Completed idempotency row missing result');
          }
          const parsed: unknown = JSON.parse(existing.result_json);
          if (!isJsonValue(parsed)) {
            throw new PlatformError('INTERNAL', 'Stored idempotency result is not JSON');
          }
          return { kind: 'replay', output: parsed } as const;
        }

        if (existing.status === 'in_progress') {
          throw new PlatformError(
            'CONFLICT',
            'An invocation with this idempotency key is already in progress',
            {
              retryable: true,
              details: { reason: 'idempotency_in_progress' },
            },
          );
        }

        throw ambiguousError();
      });
    },

    complete(scope, key, inputDigest, output) {
      assertKey(key);
      assertDigest(inputDigest);
      const resultJson = assertBoundedResult(output);
      const nowIso = iso(clock());
      transaction(db, () => {
        const existing = read(scope, key);
        if (!existing || existing.status !== 'in_progress') {
          throw new PlatformError('INTERNAL', 'Idempotency complete without in_progress claim');
        }
        if (existing.input_digest !== inputDigest) {
          throw new PlatformError('INTERNAL', 'Idempotency complete digest mismatch');
        }
        db.prepare(
          `UPDATE function_idempotency
           SET status = 'completed', result_json = ?, error_code = NULL
           WHERE installation_id = ? AND function_id = ? AND function_version = ?
             AND actor_kind = ? AND actor_id = ? AND idempotency_key = ?
             AND status = 'in_progress'`,
        ).run(resultJson, ...scopeParams(scope), key);
      });
      void nowIso;
    },

    release(scope, key) {
      assertKey(key);
      db.prepare(
        `DELETE FROM function_idempotency
         WHERE installation_id = ? AND function_id = ? AND function_version = ?
           AND actor_kind = ? AND actor_id = ? AND idempotency_key = ?
           AND status = 'in_progress'`,
      ).run(...scopeParams(scope), key);
    },
  };
}
