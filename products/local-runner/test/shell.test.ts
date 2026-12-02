import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { SHELL_CSP, startRunner, type RunningRunner } from '../src/index.js';
import { httpCall, type HttpRes } from './http-helpers.js';

let dir: string;
let runner: RunningRunner;
let key: string;
let origin: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'shell-'));
  const root = join(dir, 'ws');
  initWorkspace(root);
  const shell = join(dir, 'shell-dist');
  mkdirSync(join(shell, 'assets'), { recursive: true });
  writeFileSync(join(shell, 'index.html'), '<!doctype html><title>Platform control plane</title>');
  writeFileSync(join(shell, 'apps.html'), '<!doctype html><title>Apps</title>');
  writeFileSync(join(shell, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(shell, 'assets', 'app.js.map'), '{}');
  writeFileSync(join(shell, 'assets', 'data.bin'), 'x');
  writeFileSync(join(shell, '.secret'), 'nope');
  writeFileSync(join(dir, 'outside.txt'), 'outside-secret');
  symlinkSync(join(dir, 'outside.txt'), join(shell, 'assets', 'link.txt'));
  runner = await startRunner({ root, shutdownGraceMs: 300, testMode: true, shellDir: shell });
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  origin = runner.url;
});
afterEach(async () => {
  await runner.stop('test-cleanup');
  rmSync(dir, { recursive: true, force: true });
});

const admin = (method: string, path: string, body?: unknown) =>
  httpCall(runner.port, method, path, { body, headers: { authorization: `Bearer ${key}` } });
const get = (path: string, headers: Record<string, string> = {}) =>
  httpCall(runner.port, 'GET', path, { headers });

async function signIn(as?: string): Promise<{ cookie: string; res: HttpRes }> {
  const code = (await admin('POST', '/_admin/exchange', as ? { as } : {})).body.data.code as string;
  const res = await httpCall(runner.port, 'POST', '/auth/exchange', {
    headers: { origin },
    body: { code },
  });
  return { cookie: (res.headers['set-cookie'] as string[])[0]!.split(';')[0]!, res };
}
async function persona(role: string) {
  const user = (await admin('POST', '/_admin/users', { displayName: `P ${role}`, role })).body.data
    .user;
  return signIn(user.id);
}

describe('static shell', () => {
  it('serves apps.html on the apps UI port with a strict CSP and hardening headers', async () => {
    const res = await get('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(String(res.body)).toContain('<title>Apps</title>');
    // ADR-0012: shell allowlists the guest origin in frame-src (default SHELL_CSP keeps frame-src 'none').
    expect(res.headers['content-security-policy']).toContain(
      `frame-src http://127.0.0.1:${runner.guestPort}`,
    );
    expect(res.headers['content-security-policy']).toMatch(/default-src 'self'/);
    expect(res.headers['content-security-policy']).toMatch(/frame-ancestors 'none'/);
    expect(res.headers['content-security-policy']).not.toMatch(/unsafe-/);
    expect(SHELL_CSP).toMatch(/frame-src 'none'/);
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('serves assets with correct types, HEAD without a body, and rejects other methods', async () => {
    const js = await get('/assets/app.js');
    expect(js.status).toBe(200);
    expect(js.headers['content-type']).toMatch(/text\/javascript/);
    expect(js.headers['content-security-policy']).toBeUndefined();
    const head = await httpCall(runner.port, 'HEAD', '/assets/app.js');
    expect(head.status).toBe(200);
    expect(head.body).toBe('');
    expect((await httpCall(runner.port, 'POST', '/', { body: {} })).status).toBe(400);
  });

  it('is not escapable: traversal, dotfiles, symlinks out of the root, unknown types, NULs', async () => {
    for (const path of [
      '/../outside.txt',
      '/%2e%2e/outside.txt',
      '/assets/%2e%2e/%2e%2e/outside.txt',
      '/assets/..%2f..%2foutside.txt',
      '/.secret',
      '/assets/link.txt',
      '/assets/data.bin',
      '/assets/nope.js',
      '//assets//app.js',
    ]) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('outside-secret');
    }
    // WHATWG URL parsing folds `.%2e` into `..`, so this resolves to /index.html inside the root, never outside.
    const folded = await get('/assets/.%2e/index.html');
    expect(folded.status).toBe(200);
    expect(String(folded.body)).toContain('<title>Platform control plane</title>');
    expect((await get('/assets/%00.js')).status).toBe(400);
    expect((await get('/assets/%E0%A4%A.js')).status).toBe(400);
    expect((await get('/assets%5capp.js')).status).toBe(400);
  });

  it('never shadows API, RPC, auth, admin or health routes', async () => {
    expect((await get('/healthz')).body.ok).toBe(true);
    expect((await get('/healthz')).body.role).toBe('control-plane');
    expect((await get('/api/nope')).status).toBe(401);
    expect((await get('/rpc/nope')).status).toBe(404);
    expect((await get('/auth/nope')).status).toBe(404);
    expect((await get('/_admin/users')).status).toBe(401);
  });

  it('serves apps UI and control UI on distinct public ports', async () => {
    const apps = await get('/');
    expect(apps.status).toBe(200);
    expect(String(apps.body)).toContain('<title>Apps</title>');
    expect(runner.controlUiUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(runner.controlUiPort).not.toBe(runner.port);
    expect(runner.controlPort).not.toBe(runner.port);
    expect(runner.controlPort).not.toBe(runner.controlUiPort);
    const control = await httpCall(runner.controlUiPort, 'GET', '/');
    expect(control.status).toBe(200);
    expect(String(control.body)).toContain('Platform control plane');
  });

  it('reports a missing build honestly', async () => {
    const root2 = join(dir, 'ws2');
    initWorkspace(root2);
    const r2 = await startRunner({ root: root2, shellDir: null });
    try {
      const res = await httpCall(r2.port, 'GET', '/');
      expect(res.status).toBe(404);
      expect(res.body.error.message).toMatch(/not built/);
    } finally {
      await r2.stop();
    }
  });
});

describe('shell API', () => {
  it('requires a session and our own origin', async () => {
    for (const path of ['/api/workspace', '/api/logs', '/api/users']) {
      expect((await get(path)).status, path).toBe(401);
    }
    const { cookie } = await signIn();
    expect((await get('/api/workspace', { cookie })).status).toBe(200);
    expect((await get('/api/workspace', { cookie, origin: 'http://evil.example' })).status).toBe(
      403,
    );
    expect(
      (
        await httpCall(runner.port, 'POST', '/api/workspace', {
          headers: { cookie, origin },
          body: {},
        })
      ).status,
    ).toBe(400);
    expect(
      (await get('/api/workspace', { cookie: cookie.replace('platform_session_', 'x_') })).status,
    ).toBe(401);
  });

  it('gives the owner workspace, logs and users; members and viewers get workspace only', async () => {
    const owner = await signIn();
    const ws = await get('/api/workspace', { cookie: owner.cookie });
    expect(ws.body.data.user.roles).toEqual(['owner']);
    expect(ws.body.data.runner).toMatchObject({ version: '0.0.0', epoch: 1 });
    const logs = await get('/api/logs?lines=5', { cookie: owner.cookie });
    expect(logs.status).toBe(200);
    expect(logs.body.data.lines.length).toBeGreaterThan(0);
    expect(logs.body.data.lines.length).toBeLessThanOrEqual(5);
    expect(JSON.stringify(logs.body)).not.toContain(key);
    expect((await get('/api/users', { cookie: owner.cookie })).body.data.users).toHaveLength(1);
    for (const bad of ['0', '1001', 'abc', '1.5']) {
      expect((await get(`/api/logs?lines=${bad}`, { cookie: owner.cookie })).status, bad).toBe(422);
    }

    for (const role of ['member', 'viewer']) {
      const p = await persona(role);
      expect((await get('/api/workspace', { cookie: p.cookie })).status).toBe(200);
      expect((await get('/api/logs', { cookie: p.cookie })).status, role).toBe(403);
      expect((await get('/api/users', { cookie: p.cookie })).status, role).toBe(403);
    }
    const dev = await persona('developer');
    expect((await get('/api/logs', { cookie: dev.cookie })).status).toBe(200);
    expect((await get('/api/users', { cookie: dev.cookie })).status).toBe(403);
  });
});
