import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  authenticateSession,
  bootstrapOwner,
  csrfTokenFor,
  createPersona,
  disableUser,
  issueExchangeCode,
  listUsers,
  openControlDb,
  redeemExchangeCode,
  revokeSession,
  verifyCsrf,
  type Clock,
} from '../src/index.js';

let dir: string;
let db: DatabaseSync;
let t: number;
const clock: Clock = { now: () => new Date(t) };
const advance = (ms: number) => {
  t += ms;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'idn-'));
  db = openControlDb(join(dir, 'control.sqlite')).db;
  t = Date.parse('2026-06-01T12:00:00.000Z');
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const login = (userId: string) =>
  redeemExchangeCode(db, issueExchangeCode(db, { userId, clock }).code, { clock });

describe('bootstrap and personas', () => {
  it('bootstraps exactly one owner, idempotently', () => {
    const a = bootstrapOwner(db, { displayName: 'Ada', clock });
    const b = bootstrapOwner(db, { displayName: 'Someone else', clock });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.user.id).toBe(a.user.id);
    expect(a.user.roles).toEqual(['owner']);
    expect(listUsers(db)).toHaveLength(1);
  });

  it('creates developer/member/viewer personas but refuses a second owner or bad input', () => {
    bootstrapOwner(db, { displayName: 'Ada', clock });
    for (const role of ['developer', 'member', 'viewer'] as const) {
      expect(createPersona(db, { displayName: `P ${role}`, role, clock }).roles).toEqual([role]);
    }
    expect(() =>
      createPersona(db, { displayName: 'X', role: 'owner' as never, clock }),
    ).toThrowError(/developer, member, viewer/);
    expect(() => createPersona(db, { displayName: '  ', role: 'member', clock })).toThrowError(
      /displayName/,
    );
    expect(() =>
      createPersona(db, { displayName: 'a\u0000b', role: 'member', clock }),
    ).toThrowError(/displayName/);
    expect(listUsers(db).map((u) => u.roles[0])).toEqual([
      'owner',
      'developer',
      'member',
      'viewer',
    ]);
  });
});

describe('exchange code → browser session', () => {
  it('redeems once; a replay fails; the session authenticates and carries CSRF', () => {
    const owner = bootstrapOwner(db, { displayName: 'Ada', clock }).user;
    const { code } = issueExchangeCode(db, { userId: owner.id, clock });
    const session = redeemExchangeCode(db, code, { clock });
    expect(session.user.id).toBe(owner.id);
    expect(() => redeemExchangeCode(db, code, { clock })).toThrowError(
      /Invalid, expired or already used/,
    );

    const actor = authenticateSession(db, session.sessionToken, { clock });
    expect(actor?.user.id).toBe(owner.id);
    expect(csrfTokenFor(session.sessionToken)).toBe(session.csrfToken);
    expect(verifyCsrf(session.sessionToken, session.csrfToken)).toBe(true);
    expect(verifyCsrf(session.sessionToken, 'pxf_wrong')).toBe(false);
    expect(verifyCsrf(session.sessionToken, undefined)).toBe(false);
    expect(verifyCsrf(login(owner.id).sessionToken, session.csrfToken)).toBe(false); // per-session
    // The exchange code is not itself a session credential.
    expect(authenticateSession(db, code, { clock })).toBeUndefined();
    // Session tokens are not accepted as exchange codes.
    expect(() => redeemExchangeCode(db, session.sessionToken, { clock })).toThrowError(/Invalid/);
  });

  it('concurrent redemption of one code yields exactly one session', () => {
    const owner = bootstrapOwner(db, { displayName: 'Ada', clock }).user;
    const { code } = issueExchangeCode(db, { userId: owner.id, clock });
    const other = openControlDb(join(dir, 'control.sqlite')).db;
    try {
      const results = [db, other].map((d) => {
        try {
          return redeemExchangeCode(d, code, { clock });
        } catch {
          return undefined;
        }
      });
      expect(results.filter(Boolean)).toHaveLength(1);
    } finally {
      other.close();
    }
  });

  it('expires codes after 60s and rejects malformed codes without leaking why', () => {
    const owner = bootstrapOwner(db, { displayName: 'Ada', clock }).user;
    const { code } = issueExchangeCode(db, { userId: owner.id, clock });
    advance(60_001);
    expect(() => redeemExchangeCode(db, code, { clock })).toThrowError(
      /Invalid, expired or already used/,
    );
    for (const bad of ['', 'x', 'pxc_' + 'a'.repeat(500), undefined as never]) {
      expect(() => redeemExchangeCode(db, bad, { clock })).toThrowError(
        /Invalid, expired or already used/,
      );
    }
  });

  it('stores only hashes: no raw token appears anywhere in the database', () => {
    const owner = bootstrapOwner(db, { displayName: 'Ada', clock }).user;
    const { code } = issueExchangeCode(db, { userId: owner.id, clock });
    const session = redeemExchangeCode(db, code, { clock });
    const dump = JSON.stringify([
      db.prepare('SELECT * FROM sessions').all(),
      db.prepare('SELECT * FROM audit_records').all(),
    ]);
    for (const secret of [code, session.sessionToken, session.csrfToken]) {
      expect(dump).not.toContain(secret);
    }
  });
});

describe('session lifetime and revocation', () => {
  it('enforces idle and absolute expiry', () => {
    const owner = bootstrapOwner(db, { displayName: 'Ada', clock }).user;
    const s = login(owner.id);
    advance(30 * 60_000);
    expect(authenticateSession(db, s.sessionToken, { clock })).toBeDefined(); // touches last_used
    advance(30 * 60_000);
    expect(authenticateSession(db, s.sessionToken, { clock })).toBeDefined(); // still within idle window
    advance(61 * 60_000);
    expect(authenticateSession(db, s.sessionToken, { clock })).toBeUndefined(); // idle > 60 min

    const s2 = login(owner.id);
    for (let i = 0; i < 8; i++) {
      advance(59 * 60_000);
      authenticateSession(db, s2.sessionToken, { clock });
    }
    advance(10 * 60_000); // 482 min since login, never idle
    expect(authenticateSession(db, s2.sessionToken, { clock })).toBeUndefined(); // absolute 8h
  });

  it('revokeSession and disableUser cut access immediately; the owner cannot be disabled', () => {
    const owner = bootstrapOwner(db, { displayName: 'Ada', clock }).user;
    const dev = createPersona(db, { displayName: 'Dev', role: 'developer', clock });
    const a = login(dev.id);
    const actor = authenticateSession(db, a.sessionToken, { clock })!;
    revokeSession(db, actor.sessionId, clock);
    expect(authenticateSession(db, a.sessionToken, { clock })).toBeUndefined();

    const b = login(dev.id);
    const pending = issueExchangeCode(db, { userId: dev.id, clock });
    disableUser(db, dev.id, clock);
    expect(authenticateSession(db, b.sessionToken, { clock })).toBeUndefined();
    expect(() => redeemExchangeCode(db, pending.code, { clock })).toThrowError(/Invalid/);
    expect(() => issueExchangeCode(db, { userId: dev.id, clock })).toThrowError(/disabled/);
    expect(() => disableUser(db, owner.id, clock)).toThrowError(/owner cannot be disabled/);
    expect(() => disableUser(db, 'usr_missing', clock)).toThrowError(/Unknown user/);
  });

  it('records identity events in the append-only audit log', () => {
    const owner = bootstrapOwner(db, { displayName: 'Ada', clock }).user;
    login(owner.id);
    const actions = (
      db.prepare('SELECT action FROM audit_records ORDER BY seq').all() as Array<{ action: string }>
    ).map((r) => r.action);
    expect(actions).toEqual([
      'identity.owner.bootstrap',
      'identity.exchange.issue',
      'identity.session.create',
    ]);
    expect(() => db.exec('DELETE FROM audit_records')).toThrowError(/append-only/);
  });
});
