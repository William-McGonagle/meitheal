/**
 * Function idempotency store interface + in-process test double.
 * Production uses createFunctionIdempotencyStore from @meitheal/adapter-sqlite (control DB).
 */

import { createHash } from 'node:crypto';
import { PlatformError, canonicalize, type JsonValue } from '@meitheal/contracts';
import type {
  FunctionIdempotencyBegin,
  FunctionIdempotencyScope,
  FunctionIdempotencyStore,
} from '@meitheal/adapter-sqlite';

export type {
  FunctionIdempotencyBegin,
  FunctionIdempotencyScope,
  FunctionIdempotencyStore,
} from '@meitheal/adapter-sqlite';

export type IdempotencyStore = FunctionIdempotencyStore;
export type IdempotencyScope = FunctionIdempotencyScope;
export type IdempotencyBegin = FunctionIdempotencyBegin;

const MAX_KEY_BYTES = 256;
const MAX_ENTRIES = 2_048;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

type Status = 'in_progress' | 'completed' | 'failed_ambiguous';

interface Entry {
  inputDigest: string;
  status: Status;
  output?: JsonValue;
  createdAt: number;
  expiresAt: number;
}

function slotKey(scope: FunctionIdempotencyScope, key: string): string {
  return [
    scope.installationId,
    scope.functionId,
    scope.version,
    scope.actorKind,
    scope.actorId,
    key,
  ].join('\0');
}

/**
 * In-process test double (NOT for production). Named createInProcess* per platform rules.
 */
export function createInProcessIdempotencyStore(
  options: {
    readonly clock?: () => number;
    readonly ttlMs?: number;
  } = {},
): IdempotencyStore {
  const map = new Map<string, Entry>();
  const clock = options.clock ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;

  const assertKey = (key: string): void => {
    if (Buffer.byteLength(key, 'utf8') > MAX_KEY_BYTES) {
      throw new PlatformError('INVALID_REQUEST', 'Idempotency key too long');
    }
  };

  const purge = (now: number): void => {
    for (const [k, v] of map) {
      if (v.expiresAt < now) map.delete(k);
    }
  };

  return {
    inputDigest(input) {
      return `sha256:${createHash('sha256').update(canonicalize(input)).digest('hex')}`;
    },
    maintain() {
      const now = clock();
      purge(now);
      for (const [k, v] of map) {
        if (v.status === 'in_progress') {
          const next: Entry = {
            inputDigest: v.inputDigest,
            status: 'failed_ambiguous',
            createdAt: v.createdAt,
            expiresAt: v.expiresAt,
          };
          map.set(k, next);
        }
      }
    },
    begin(scope, key, inputDigest) {
      assertKey(key);
      const now = clock();
      purge(now);
      const sk = slotKey(scope, key);
      const existing = map.get(sk);
      if (!existing) {
        if (map.size >= MAX_ENTRIES) {
          const drop = Math.max(1, Math.floor(MAX_ENTRIES * 0.1));
          const keys = [...map.keys()].slice(0, drop);
          for (const k of keys) map.delete(k);
        }
        map.set(sk, {
          inputDigest,
          status: 'in_progress',
          createdAt: now,
          expiresAt: now + ttlMs,
        });
        return { kind: 'proceed' };
      }
      if (existing.status === 'failed_ambiguous') {
        throw new PlatformError(
          'CONFLICT',
          'A previous invocation with this idempotency key may have already taken effect; use a new key to retry',
          {
            retryable: false,
            details: { reason: 'idempotency_ambiguous' },
          },
        );
      }
      if (existing.inputDigest !== inputDigest) {
        throw new PlatformError('CONFLICT', 'Idempotency key was reused with a different input', {
          retryable: false,
          details: { reason: 'idempotency_digest_mismatch' },
        });
      }
      if (existing.status === 'completed') {
        return { kind: 'replay', output: existing.output as JsonValue };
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
      throw new PlatformError(
        'CONFLICT',
        'A previous invocation with this idempotency key may have already taken effect; use a new key to retry',
        {
          retryable: false,
          details: { reason: 'idempotency_ambiguous' },
        },
      );
    },
    complete(scope, key, inputDigest, output) {
      assertKey(key);
      const sk = slotKey(scope, key);
      const existing = map.get(sk);
      if (!existing || existing.status !== 'in_progress' || existing.inputDigest !== inputDigest) {
        throw new PlatformError('INTERNAL', 'Idempotency complete without in_progress claim');
      }
      map.set(sk, { ...existing, status: 'completed', output });
    },
    release(scope, key) {
      assertKey(key);
      const sk = slotKey(scope, key);
      const existing = map.get(sk);
      if (existing?.status === 'in_progress') map.delete(sk);
    },
  };
}

/** @deprecated Use createInProcessIdempotencyStore — kept as alias for older unit tests. */
export const createIdempotencyStore = createInProcessIdempotencyStore;
