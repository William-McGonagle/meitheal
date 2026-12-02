import { describe, expect, it } from 'vitest';
import { PlatformError, type Digest } from '@meitheal/contracts';
import { createUiSessionRegistry } from '../src/ui/ui-session-registry.js';
import { assertValidOutgoingTree, sanitizeNavigate, sanitizeToast } from '../src/ui/ui-validate.js';

const DIGEST = `sha256:${'ab'.repeat(32)}` as Digest;

function seed(
  reg: ReturnType<typeof createUiSessionRegistry>,
  overrides: Partial<{
    userId: string;
    appId: string;
    viewId: string;
    installationId: string;
    releaseId: string;
    appVersion: string;
    now: number;
    ttlMs: number;
  }> = {},
) {
  return reg.create({
    userId: overrides.userId ?? 'usr_a',
    appId: overrides.appId ?? 'notes',
    viewId: overrides.viewId ?? 'notes.board',
    installationId: overrides.installationId ?? 'ins_1',
    releaseId: overrides.releaseId ?? 'rel_1',
    artifactDigest: DIGEST,
    appVersion: overrides.appVersion ?? '1.0.0',
    ...(overrides.now !== undefined ? { now: overrides.now } : {}),
    ...(overrides.ttlMs !== undefined ? { ttlMs: overrides.ttlMs } : {}),
  });
}

describe('ui-session-registry', () => {
  it('creates sessions with unique ids and enforces per-user/app bound', () => {
    const reg = createUiSessionRegistry({ maxPerUserApp: 2 });
    const a = seed(reg);
    expect(a.sessionId.startsWith('uis_')).toBe(true);
    expect(a.sequence).toBe(0);
    expect(a.closed).toBe(false);
    seed(reg);
    expect(() => seed(reg)).toThrow(PlatformError);
  });

  it('allows separate bounds per user and per app', () => {
    const reg = createUiSessionRegistry({ maxPerUserApp: 1 });
    seed(reg, { userId: 'usr_a', appId: 'notes' });
    seed(reg, { userId: 'usr_b', appId: 'notes' });
    seed(reg, { userId: 'usr_a', appId: 'tasks' });
    expect(() => seed(reg, { userId: 'usr_a', appId: 'notes' })).toThrow(/Too many UI sessions/);
  });

  it('denies other users without revealing existence', () => {
    const reg = createUiSessionRegistry();
    const s = seed(reg);
    expect(reg.getForUser(s.sessionId, 'usr_b')).toBeUndefined();
    expect(reg.getForUser('uis_missing', 'usr_a')).toBeUndefined();
    expect(() => reg.requireForUser(s.sessionId, 'usr_b')).toThrow(/not found/i);
    expect(reg.requireForUser(s.sessionId, 'usr_a').sessionId).toBe(s.sessionId);
  });

  it('expires sessions and serializes actions', async () => {
    const reg = createUiSessionRegistry({ defaultTtlMs: 10 });
    const s = seed(reg, { now: 1_000, ttlMs: 50 });
    const order: number[] = [];
    const p1 = reg.runSerialized(s, async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push(1);
      return 1;
    });
    const p2 = reg.runSerialized(s, async () => {
      order.push(2);
      return 2;
    });
    await expect(Promise.all([p1, p2])).resolves.toEqual([1, 2]);
    expect(order).toEqual([1, 2]);
    s.expiresAt = Date.now() - 1;
    expect(reg.sweepExpired()).toHaveLength(1);
    expect(reg.getForUser(s.sessionId, 'usr_a')).toBeUndefined();
  });

  it('markClosed clears replays and hides the session', () => {
    const reg = createUiSessionRegistry();
    const s = seed(reg);
    s.replays.set('cor_x', { sequence: 1 });
    expect(reg.markClosed(s.sessionId)?.sessionId).toBe(s.sessionId);
    expect(s.closed).toBe(true);
    expect(s.replays.size).toBe(0);
    expect(reg.getForUser(s.sessionId, 'usr_a')).toBeUndefined();
    expect(reg.markClosed('uis_nope')).toBeUndefined();
  });

  it('lists open sessions by child key and pins release fields', () => {
    const reg = createUiSessionRegistry();
    const a = seed(reg, { appVersion: '1.0.0', releaseId: 'rel_old' });
    const b = seed(reg, {
      userId: 'usr_b',
      appVersion: '1.1.0',
      releaseId: 'rel_new',
      installationId: 'ins_1',
    });
    const listed = reg.listByChildKey(a.childKey);
    expect(listed.map((s) => s.sessionId)).toEqual([a.sessionId]);
    expect(listed[0]?.releaseId).toBe('rel_old');
    expect(a.artifactDigest).toBe(DIGEST);
    expect(b.appVersion).toBe('1.1.0');
  });

  it('getForUser closes expired sessions lazily', () => {
    const reg = createUiSessionRegistry();
    const s = seed(reg, { now: Date.now() - 10_000, ttlMs: 1 });
    expect(reg.getForUser(s.sessionId, 'usr_a')).toBeUndefined();
    expect(s.closed).toBe(true);
  });

  it('stores correlation replays without re-running callers', async () => {
    const reg = createUiSessionRegistry();
    const s = seed(reg);
    let runs = 0;
    const first = await reg.runSerialized(s, async () => {
      runs += 1;
      const body = { sequence: 1, patches: { ops: [] } };
      s.replays.set('cor_1', body);
      return body;
    });
    const cached = s.replays.get('cor_1');
    expect(cached).toEqual(first);
    expect(runs).toBe(1);
  });
});

describe('ui-validate', () => {
  it('accepts a minimal valid tree and rejects junk', () => {
    const ok = assertValidOutgoingTree({
      type: 'Text',
      props: { content: 'hello' },
    });
    expect(ok.tree.type).toBe('Text');
    expect(() => assertValidOutgoingTree({ type: 'Script', props: {} })).toThrow(PlatformError);
    expect(() => assertValidOutgoingTree('nope')).toThrow(PlatformError);
  });

  it('sanitizes toast and navigate', () => {
    expect(sanitizeNavigate('/apps/notes')).toBe('/apps/notes');
    expect(sanitizeNavigate('https://evil.example')).toBeUndefined();
    expect(sanitizeToast({ message: 'Saved', tone: 'success' })).toEqual({
      message: 'Saved',
      tone: 'success',
    });
    expect(sanitizeToast({ message: '' })).toBeUndefined();
  });
});
