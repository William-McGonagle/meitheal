import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import {
  apiKeyAllowsFunction,
  apiKeyAllowsRoute,
  createApiKey,
  getApiKey,
  hashApiKeySecret,
  listApiKeys,
  listGrants,
  openControlDb,
  revokeApiKey,
  touchLastUsed,
  verifyApiKey,
  type Clock,
} from '../src/index.js';

let dir: string;
let db: DatabaseSync;
let nowMs: number;
const clock: Clock = { now: () => new Date(nowMs) };

beforeEach(() => {
  nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  dir = mkdtempSync(join(tmpdir(), 'api-keys-'));
  db = openControlDb(join(dir, 'control.sqlite')).db;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const base = {
  appId: 'crm',
  name: 'ci',
  createdBy: 'usr_owner',
  scopes: { routes: ['customers.list'], functions: ['crm.ping'] },
} as const;

describe('api key store', () => {
  it('returns the secret once and stores only its hash', () => {
    const { record, secret } = createApiKey(db, { ...base, clock });
    expect(secret).toMatch(/^pak_[A-Za-z0-9_-]{43}$/);
    expect(record).toMatchObject({
      appId: 'crm',
      name: 'ci',
      keyPrefix: secret.slice(4, 12),
      scopes: { routes: ['customers.list'], functions: ['crm.ping'] },
      lastUsedAt: null,
      revokedAt: null,
      expiresAt: null,
    });
    expect(JSON.stringify(record)).not.toContain(secret);

    const row = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(record.id) as Record<
      string,
      string
    >;
    expect(row['key_hash']).toBe(hashApiKeySecret(secret));
    expect(JSON.stringify(row)).not.toContain(secret);
    // Neither list nor get ever expose secret material.
    expect(JSON.stringify(listApiKeys(db, 'crm'))).not.toContain(secret);
    expect(JSON.stringify(getApiKey(db, record.id))).not.toContain(secret);
    expect(JSON.stringify(listApiKeys(db, 'crm'))).not.toContain(hashApiKeySecret(secret));
  });

  it('creates a service principal and explicit function grants', () => {
    const { record } = createApiKey(db, {
      ...base,
      scopes: { routes: ['*'], functions: ['crm.ping', '*'] },
      clock,
    });
    const principal = db
      .prepare('SELECT kind, disabled_at FROM principals WHERE id = ?')
      .get(record.principalId);
    expect(principal).toMatchObject({ kind: 'service', disabled_at: null });
    const grants = listGrants(db).filter((g) => g.subject.id === record.principalId);
    // Wildcard function scope mints no implicit grant.
    expect(grants.map((g) => [g.subject.kind, g.resource, g.operations])).toEqual([
      ['service', 'function/crm.ping', ['invoke']],
    ]);
  });

  it('verifies active keys and resolves the principal', () => {
    const { record, secret } = createApiKey(db, { ...base, clock });
    const verified = verifyApiKey(db, secret, { clock });
    expect(verified?.record.id).toBe(record.id);
    expect(verified?.principal).toMatchObject({ id: record.principalId, kind: 'service' });
  });

  it('rejects malformed, unknown, and tampered secrets', () => {
    const { secret } = createApiKey(db, { ...base, clock });
    expect(verifyApiKey(db, '')).toBeNull();
    expect(verifyApiKey(db, 'pak_short')).toBeNull();
    expect(verifyApiKey(db, `pak_${'A'.repeat(43)}`)).toBeNull();
    expect(verifyApiKey(db, secret.slice(0, -1) + (secret.endsWith('A') ? 'B' : 'A'))).toBeNull();
    expect(verifyApiKey(db, secret.replace('pak_', 'xxx_'))).toBeNull();
  });

  it('revokes: key stops verifying, principal disabled, grants revoked, idempotent', () => {
    const { record, secret } = createApiKey(db, { ...base, clock });
    nowMs += 1000;
    const revoked = revokeApiKey(db, record.id, clock);
    expect(revoked.revokedAt).toBe('2026-06-01T12:00:01.000Z');
    expect(verifyApiKey(db, secret, { clock })).toBeNull();
    expect(
      db.prepare('SELECT disabled_at FROM principals WHERE id = ?').get(record.principalId),
    ).toMatchObject({ disabled_at: '2026-06-01T12:00:01.000Z' });
    expect(listGrants(db).filter((g) => g.subject.id === record.principalId)).toEqual([]);
    nowMs += 1000;
    expect(revokeApiKey(db, record.id, clock).revokedAt).toBe('2026-06-01T12:00:01.000Z');
    expect(() => revokeApiKey(db, 'key_missing', clock)).toThrowError(PlatformError);
  });

  it('expires keys', () => {
    const { secret } = createApiKey(db, {
      ...base,
      expiresAt: '2026-06-01T12:00:10.000Z',
      clock,
    });
    nowMs += 5_000;
    expect(verifyApiKey(db, secret, { clock })).not.toBeNull();
    nowMs += 5_000;
    expect(verifyApiKey(db, secret, { clock })).toBeNull();
  });

  it('touchLastUsed records and throttles', () => {
    const { record } = createApiKey(db, { ...base, clock });
    expect(touchLastUsed(db, record.id, { clock, minIntervalMs: 60_000 })).toBe(true);
    expect(getApiKey(db, record.id)?.lastUsedAt).toBe('2026-06-01T12:00:00.000Z');
    nowMs += 10_000;
    expect(touchLastUsed(db, record.id, { clock, minIntervalMs: 60_000 })).toBe(false);
    expect(getApiKey(db, record.id)?.lastUsedAt).toBe('2026-06-01T12:00:00.000Z');
    expect(touchLastUsed(db, record.id, { clock })).toBe(true);
    expect(getApiKey(db, record.id)?.lastUsedAt).toBe('2026-06-01T12:00:10.000Z');
  });

  it('lists per app, newest first, including revoked keys', () => {
    const a = createApiKey(db, { ...base, name: 'a', clock });
    nowMs += 1000;
    const b = createApiKey(db, { ...base, name: 'b', clock });
    createApiKey(db, { ...base, appId: 'other', clock });
    revokeApiKey(db, a.record.id, clock);
    expect(listApiKeys(db, 'crm').map((k) => [k.name, k.revokedAt !== null])).toEqual([
      ['b', false],
      ['a', true],
    ]);
    expect(listApiKeys(db, 'crm')[0]?.id).toBe(b.record.id);
    expect(listApiKeys(db, 'nobody')).toEqual([]);
  });

  it('validates input (default deny: scope required)', () => {
    const bad = (patch: Record<string, unknown>) =>
      expect(() => createApiKey(db, { ...base, ...patch, clock } as never)).toThrowError(
        PlatformError,
      );
    bad({ scopes: {} });
    bad({ scopes: { routes: [], functions: [] } });
    bad({ scopes: { routes: ['bad id!'] } });
    bad({ name: '' });
    bad({ appId: '' });
    bad({ expiresAt: 'tomorrow' });
    bad({ expiresAt: '2020-01-01T00:00:00.000Z' });
    expect(db.prepare('SELECT count(*) AS n FROM api_keys').get()).toMatchObject({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM principals WHERE kind = 'service'").get(),
    ).toMatchObject({
      n: 0,
    });
  });

  it('scope helpers honour ids and wildcards only', () => {
    expect(apiKeyAllowsRoute({ routes: ['a'], functions: [] }, 'a')).toBe(true);
    expect(apiKeyAllowsRoute({ routes: ['a'], functions: [] }, 'b')).toBe(false);
    expect(apiKeyAllowsRoute({ routes: ['*'], functions: [] }, 'b')).toBe(true);
    expect(apiKeyAllowsRoute({ routes: [], functions: ['*'] }, 'b')).toBe(false);
    expect(apiKeyAllowsFunction({ routes: [], functions: ['f'] }, 'f')).toBe(true);
    expect(apiKeyAllowsFunction({ routes: ['*'], functions: [] }, 'f')).toBe(false);
  });
});
