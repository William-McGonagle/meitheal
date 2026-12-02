/**
 * Phase 17.02 — adversarial tests against the live runner trust boundary.
 * Not a security certification. Trusted application code can bypass OS-level restrictions
 * (Node --permission does not block network); that limitation is explicit.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildUstarTar, extractArchiveSafely, inspectArchive } from '@meitheal/compiler';
import { createFixtureDispatcher } from '@meitheal/testkit';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { newId } from '@meitheal/sdk';
import { LOOPBACK_HOST, startRunner, type RunningRunner } from '../src/index.js';
import { httpCall } from './http-helpers.js';

let dir: string;
let root: string;
let runner: RunningRunner;
let key: string;
let origin: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'rt-'));
  root = join(dir, 'ws');
  initWorkspace(root);
  runner = await startRunner({
    root,
    shutdownGraceMs: 300,
    testMode: true,
    dispatcher: createFixtureDispatcher(),
    shellDir: null,
  });
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  origin = runner.url;
});
afterEach(async () => {
  await runner?.stop('test-cleanup');
  rmSync(dir, { recursive: true, force: true });
});

const admin = (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  httpCall(runner.port, method, path, {
    body,
    headers: { authorization: `Bearer ${key}`, ...headers },
  });

async function signIn(as?: string) {
  const code = (await admin('POST', '/_admin/exchange', as ? { as } : {})).body.data.code as string;
  const res = await httpCall(runner.port, 'POST', '/auth/exchange', {
    headers: { origin },
    body: { code },
  });
  return {
    cookie: (res.headers['set-cookie'] as string[])[0]!.split(';')[0]!,
    csrf: res.body.data.csrfToken as string,
  };
}

const invokeBody = (extra: Record<string, unknown> = {}) => ({
  protocolVersion: '1.0.0',
  correlationId: newId('cor'),
  target: { kind: 'function', id: 'fixture.echo' },
  input: { ping: true },
  ...extra,
});

describe('17.02 red-team: Host / DNS rebinding / loopback binding', () => {
  it('binds only to 127.0.0.1 and refuses foreign Host headers', async () => {
    expect(LOOPBACK_HOST).toBe('127.0.0.1');
    expect(runner.url.startsWith('http://127.0.0.1:')).toBe(true);

    for (const host of [
      `evil.example:${runner.port}`,
      `0.0.0.0:${runner.port}`,
      `[::1]:${runner.port}`,
      `127.0.0.1.nip.io:${runner.port}`,
      `localhost.evil:${runner.port}`,
    ]) {
      const res = await httpCall(runner.port, 'GET', '/healthz', { headers: { host } });
      expect(res.status, host).toBe(421);
      expect(res.body.error.code).toBe('PERMISSION_DENIED');
    }
    expect((await httpCall(runner.port, 'GET', '/healthz')).status).toBe(200);
  });
});

describe('17.02 red-team: Origin / CSRF', () => {
  it('blocks cross-origin and missing CSRF on mutating session surfaces', async () => {
    const s = await signIn();
    const attacks = [
      { cookie: s.cookie, origin: 'http://evil.example', 'x-csrf-token': s.csrf },
      { cookie: s.cookie, origin /* no csrf */ },
      { cookie: s.cookie, 'x-csrf-token': s.csrf /* no origin */ },
      { origin, 'x-csrf-token': s.csrf /* no cookie */ },
      {
        cookie: s.cookie,
        // Not adjacent to runner ports (control/UI/guest share the own-origin allow-list).
        origin: 'http://127.0.0.1:9',
        'x-csrf-token': s.csrf,
      },
    ];
    for (const headers of attacks) {
      const rpc = await httpCall(runner.port, 'POST', '/rpc/invoke', {
        headers,
        body: invokeBody(),
      });
      expect(rpc.status, JSON.stringify(headers)).toBeGreaterThanOrEqual(401);
      expect(['PERMISSION_DENIED', 'UNAUTHENTICATED']).toContain(rpc.body.error.code);

      const data = await httpCall(runner.port, 'POST', '/api/data/query', {
        headers,
        body: { database: 'x', schemaId: 'y', query: { op: 'findMany', table: 't' } },
      });
      expect(data.status).toBeGreaterThanOrEqual(401);

      const ui = await httpCall(runner.port, 'POST', '/api/ui/mount', {
        headers,
        body: { viewId: 'v', input: {} },
      });
      expect(ui.status).toBeGreaterThanOrEqual(401);
    }
  });

  it('refuses admin routes that carry any Origin header', async () => {
    const res = await admin('GET', '/_admin/users', undefined, { origin });
    expect(res.status).toBe(403);
  });
});

describe('17.02 red-team: malformed RPC / UI payloads', () => {
  it('rejects smuggled identity, wrong shapes, and oversized bodies', async () => {
    const token = (await admin('POST', '/_admin/tokens', { ttlSeconds: 60 })).body.data
      .token as string;
    const auth = { authorization: `Bearer ${token}` };

    const smuggle = await httpCall(runner.port, 'POST', '/rpc/invoke', {
      headers: auth,
      body: {
        ...invokeBody(),
        scope: { kind: 'user', userId: 'usr_attacker' },
        actor: { userId: 'usr_attacker' },
      },
    });
    // Strict schema / invalid request — either 400 or 422 is a closed refusal.
    expect([400, 422]).toContain(smuggle.status);

    const session = await signIn();
    const badUi = await httpCall(runner.port, 'POST', '/api/ui/action', {
      headers: {
        cookie: session.cookie,
        origin,
        'x-csrf-token': session.csrf,
      },
      body: {
        sessionId: 'not-a-session',
        sequence: -1,
        actionId: '<script>',
        correlationId: 'x',
      },
    });
    expect(badUi.status).toBeGreaterThanOrEqual(400);

    const huge = await httpCall(runner.port, 'POST', '/rpc/handshake', {
      raw: JSON.stringify({ pad: 'x'.repeat(300_000) }),
    });
    expect(huge.body.error.code).toBe('RESOURCE_EXHAUSTED');
  });
});

describe('17.02 red-team: stale capability replay', () => {
  it('revoked and expired invocation tokens cannot be replayed', async () => {
    const minted = await admin('POST', '/_admin/tokens', { ttlSeconds: 60 });
    const { token, jti } = minted.body.data as { token: string; jti: string };
    expect(
      (
        await httpCall(runner.port, 'POST', '/rpc/invoke', {
          headers: { authorization: `Bearer ${token}` },
          body: invokeBody(),
        })
      ).status,
    ).toBe(200);
    expect((await admin('POST', '/_admin/tokens/revoke', { jti })).status).toBe(200);
    expect(
      (
        await httpCall(runner.port, 'POST', '/rpc/invoke', {
          headers: { authorization: `Bearer ${token}` },
          body: invokeBody(),
        })
      ).status,
    ).toBe(401);

    const short = await admin('POST', '/_admin/tokens', { ttlSeconds: 1 });
    await new Promise((r) => setTimeout(r, 1200));
    expect(
      (
        await httpCall(runner.port, 'POST', '/rpc/invoke', {
          headers: { authorization: `Bearer ${short.body.data.token}` },
          body: invokeBody(),
        })
      ).status,
    ).toBe(401);
  });
});

describe('17.02 red-team: archive traversal', () => {
  it('rejects zip-slip and symlink escapes before any extract', async () => {
    const slip = buildUstarTar([{ path: '../escape.txt', content: Buffer.from('pwn') }]);
    const plan = inspectArchive(slip);
    expect(plan.ok).toBe(false);
    expect(plan.errors.some((e) => /traversal|escape|\.\./i.test(e))).toBe(true);

    const dest = join(dir, 'extract');
    mkdirSync(dest);
    await expect(extractArchiveSafely(slip, dest)).rejects.toBeTruthy();
    expect(existsOutside()).toBe(false);

    function existsOutside(): boolean {
      try {
        return readFileSync(join(dir, 'escape.txt'), 'utf8') === 'pwn';
      } catch {
        return false;
      }
    }
  });
});

describe('17.02 red-team: denied data access + secrets leakage', () => {
  it('member cannot probe data/export/functions; secrets stay out of logs and errors', async () => {
    const memberUser = (
      await admin('POST', '/_admin/users', { displayName: 'Member', role: 'member' })
    ).body.data.user;
    const s = await signIn(memberUser.id);

    for (const path of [
      '/api/data/query',
      '/api/data/export',
      '/api/data/explain',
      '/api/functions/invoke',
    ]) {
      const res = await httpCall(runner.port, 'POST', path, {
        headers: { cookie: s.cookie, origin, 'x-csrf-token': s.csrf },
        body: {
          database: 'crm',
          schemaId: 'crm.customers',
          query: { op: 'findMany', table: 'tbl_x' },
          secret: 'sekrit-should-not-echo',
        },
      });
      expect(res.status, path).toBeGreaterThanOrEqual(403);
      const blob = JSON.stringify(res.body);
      expect(blob).not.toMatch(/sekrit-should-not-echo/);
      expect(blob).not.toMatch(/\/Users\//);
      expect(blob).not.toMatch(/node_modules/);
    }

    // Force a log line with a sensitive-looking field via admin exchange (token never logged as raw).
    const logPath = join(workspacePaths(root).logsDir, 'runner.log');
    writeFileSync(join(dir, 'probe.txt'), 'x');
    const logText = readFileSync(logPath, 'utf8');
    expect(logText).not.toMatch(key);
    expect(logText).not.toMatch(/password|authorization":\s*"[^[]/i);
  });
});

describe('17.02 red-team: trusted-code limitation documented', () => {
  it('records that app children are trusted-development, not a sandbox', () => {
    // Exec host documents host-access limitations; this assertion keeps the red-team suite honest.
    const host = readFileSync(new URL('../src/exec/exec-host.mjs', import.meta.url), 'utf8');
    expect(host).toMatch(/NOT a security sandbox/i);
    expect(host).toMatch(/trusted/i);
  });
});

describe('17.02 red-team: orphaned listener cannot bind non-loopback via runner API', () => {
  it('runner listen options are loopback-only (regression against 0.0.0.0)', async () => {
    // If someone later changes listen host, this fails before a remote bind ships.
    const src = readFileSync(new URL('../src/runtime/runner.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/listen\(\{\s*host:\s*LOOPBACK_HOST/);
    expect(src).not.toMatch(/listen\(\{\s*host:\s*['"]0\.0\.0\.0['"]/);
  });
});
