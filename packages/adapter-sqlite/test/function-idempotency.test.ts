import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import {
  createFunctionIdempotencyStore,
  openControlDb,
  type FunctionIdempotencyScope,
} from '../src/index.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fn-idem-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const scope: FunctionIdempotencyScope = {
  installationId: 'ins_a',
  functionId: 'notes.echo',
  version: '1.0.0',
  actorKind: 'user',
  actorId: 'usr_1',
};

describe('function_idempotency store', () => {
  it('replays completed results with the same digest', () => {
    const { db } = openControlDb(join(dir, 'c.sqlite'));
    const store = createFunctionIdempotencyStore(db);
    const dig = store.inputDigest({ msg: 'a' });
    expect(store.begin(scope, 'k1', dig)).toEqual({ kind: 'proceed' });
    store.complete(scope, 'k1', dig, { msg: 'a' });
    expect(store.begin(scope, 'k1', dig)).toEqual({ kind: 'replay', output: { msg: 'a' } });
    db.close();
  });

  it('conflicts on digest mismatch and concurrent in_progress', () => {
    const { db } = openControlDb(join(dir, 'c.sqlite'));
    const store = createFunctionIdempotencyStore(db);
    const d1 = store.inputDigest({ a: 1 });
    const d2 = store.inputDigest({ a: 2 });
    expect(store.begin(scope, 'k1', d1).kind).toBe('proceed');
    try {
      store.begin(scope, 'k1', d1);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(PlatformError);
      expect((e as PlatformError).code).toBe('CONFLICT');
      expect((e as PlatformError).retryable).toBe(true);
      expect((e as PlatformError).details?.['reason']).toBe('idempotency_in_progress');
    }
    store.complete(scope, 'k1', d1, { ok: true });
    expect(() => store.begin(scope, 'k1', d2)).toThrow(PlatformError);
    db.close();
  });

  it('marks leftover in_progress as failed_ambiguous on maintain and never auto-retries', () => {
    const { db } = openControlDb(join(dir, 'c.sqlite'));
    const store = createFunctionIdempotencyStore(db);
    const dig = store.inputDigest({ x: 1 });
    store.begin(scope, 'crash', dig);
    store.maintain();
    try {
      store.begin(scope, 'crash', dig);
      expect.unreachable();
    } catch (e) {
      expect((e as PlatformError).code).toBe('CONFLICT');
      expect((e as PlatformError).retryable).toBe(false);
      expect((e as PlatformError).details?.['reason']).toBe('idempotency_ambiguous');
    }
    // Explicit new key still works.
    expect(store.begin(scope, 'crash-2', dig).kind).toBe('proceed');
    db.close();
  });

  it('isolates actors and installations; release allows retry', () => {
    const { db } = openControlDb(join(dir, 'c.sqlite'));
    const store = createFunctionIdempotencyStore(db);
    const dig = store.inputDigest({ z: 1 });
    store.begin(scope, 'shared', dig);
    store.complete(scope, 'shared', dig, { who: 'a' });
    const otherActor: FunctionIdempotencyScope = { ...scope, actorId: 'usr_2' };
    const otherInst: FunctionIdempotencyScope = { ...scope, installationId: 'ins_b' };
    expect(store.begin(otherActor, 'shared', dig).kind).toBe('proceed');
    store.complete(otherActor, 'shared', dig, { who: 'b' });
    expect(store.begin(otherInst, 'shared', dig).kind).toBe('proceed');
    store.release(otherInst, 'shared');
    expect(store.begin(otherInst, 'shared', dig).kind).toBe('proceed');
    db.close();
  });

  it('purges expired rows on access', () => {
    let now = Date.parse('2026-01-01T00:00:00.000Z');
    const { db } = openControlDb(join(dir, 'c.sqlite'));
    const store = createFunctionIdempotencyStore(db, {
      clock: () => new Date(now),
      ttlMs: 1_000,
    });
    const dig = store.inputDigest({ t: 1 });
    store.begin(scope, 'ttl', dig);
    store.complete(scope, 'ttl', dig, { ok: true });
    now += 5_000;
    expect(store.begin(scope, 'ttl', dig).kind).toBe('proceed');
    db.close();
  });
});
