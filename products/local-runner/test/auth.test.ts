import { request } from 'node:http';
import { readFileSync, statSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';

let dir: string;
let root: string;
let runner: RunningRunner;
let adminKey: string;
let origin: string;

const start = async (testMode = false) => {
  runner = await startRunner({ root, shutdownGraceMs: 300, testMode });
  adminKey = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  origin = `http://127.0.0.1:${runner.port}`;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'auth-'));
  root = join(dir, 'ws');
  initWorkspace(root);
});
afterEach(async () => {
  await runner?.stop('test-cleanup');
  rmSync(dir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Json;
}

function call(
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown; raw?: string; json?: boolean } = {},
): Promise<Res> {
  const payload =
    options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const headers: Record<string, string> = { host: `127.0.0.1:${runner.port}`, ...options.headers };
  if (payload !== undefined) {
    headers['content-length'] = String(Buffer.byteLength(payload));
    headers['content-type'] ??= 'application/json';
  }
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: runner.port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => (text += c.toString()));
      res.on('end', () => {
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const admin = (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => call(method, path, { body, headers: { authorization: `Bearer ${adminKey}`, ...headers } });

const mintCode = async (as?: string): Promise<string> => {
  const res = await admin('POST', '/_admin/exchange', as ? { as } : {});
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data.code as string;
};

const signIn = async (code: string) => {
  const res = await call('POST', '/auth/exchange', { headers: { origin }, body: { code } });
  const setCookie = (res.headers['set-cookie'] as string[] | undefined)?.[0];
  return { res, cookie: setCookie?.split(';')[0] };
};

describe('admin channel', () => {
  it('requires the per-run key, refuses browsers, and the key file is private and short-lived', async () => {
    await start();
    expect((await call('POST', '/_admin/exchange', { body: {} })).status).toBe(401);
    expect(
      (
        await call('POST', '/_admin/exchange', {
          body: {},
          headers: { authorization: 'Bearer nope' },
        })
      ).status,
    ).toBe(401);
    // A browser page (Origin present) is refused even with the key.
    expect(
      (await admin('POST', '/_admin/exchange', {}, { origin: 'http://evil.example' })).status,
    ).toBe(403);
    expect((await admin('POST', '/_admin/exchange', {}, { origin })).status).toBe(403);
    expect((await admin('GET', '/_admin/users')).status).toBe(200);
    expect((await admin('GET', '/_admin/exchange')).status).toBe(400); // wrong method
    expect((await admin('GET', '/_admin/nope')).status).toBe(404);

    const file = adminKeyPath(workspacePaths(root));
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o077).toBe(0);
    await runner.stop();
    expect(existsSync(file)).toBe(false);
  });

  it('manages personas; the owner is unique and cannot be created or disabled', async () => {
    await start();
    const created = await admin('POST', '/_admin/users', { displayName: 'Dee', role: 'developer' });
    expect(created.status).toBe(201);
    expect(
      (await admin('POST', '/_admin/users', { displayName: 'Boss', role: 'owner' })).status,
    ).toBe(422);
    expect(
      (await admin('POST', '/_admin/users', { displayName: 'X', role: 'viewer', extra: 1 })).status,
    ).toBe(422);
    const users = (await admin('GET', '/_admin/users')).body.data.users as Array<{
      roles: string[];
      id: string;
    }>;
    expect(users.map((u) => u.roles[0])).toEqual(['owner', 'developer']);
    const owner = users.find((u) => u.roles.includes('owner'))!;
    expect((await admin('POST', '/_admin/users/disable', { userId: owner.id })).status).toBe(403);
    expect((await admin('POST', '/_admin/users/disable', { userId: 'usr_nope' })).status).toBe(404);
  });
});

describe('browser exchange and session', () => {
  it('signs in once with HttpOnly SameSite=Strict cookie; replay fails; secrets never in the body', async () => {
    await start();
    const code = await mintCode();
    const { res, cookie } = await signIn(code);
    expect(res.status).toBe(200);
    const setCookie = (res.headers['set-cookie'] as string[])[0]!;
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(setCookie).toMatch(/Path=\//);
    expect(setCookie.startsWith(`platform_session_${runner.port}=`)).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain(cookie!.split('=')[1]!);
    expect(res.body.data.user.roles).toEqual(['owner']);

    const session = await call('GET', '/auth/session', { headers: { cookie: cookie! } });
    expect(session.status).toBe(200);
    expect(session.body.data.csrfToken).toBe(res.body.data.csrfToken);

    expect((await signIn(code)).res.status).toBe(401); // single use
    expect((await call('GET', '/auth/session')).status).toBe(401); // no cookie
    expect(
      (
        await call('GET', '/auth/session', {
          headers: { cookie: `platform_session_${runner.port}=pxs_forged` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call('GET', '/auth/session', {
          headers: { cookie: cookie!.replace('platform_session_', 'other_') },
        })
      ).status,
    ).toBe(401);
  });

  it('rejects foreign or missing Origin without consuming the code, and malformed bodies', async () => {
    await start();
    const code = await mintCode();
    for (const headers of [
      { origin: 'http://evil.example' },
      { origin: 'http://127.0.0.1:1' },
      {},
    ] as const) {
      expect((await call('POST', '/auth/exchange', { headers, body: { code } })).status).toBe(403);
    }
    expect(
      (
        await call('POST', '/auth/exchange', {
          headers: { origin, 'content-type': 'text/plain' },
          raw: '{}',
        })
      ).status,
    ).toBe(400);
    expect(
      (await call('POST', '/auth/exchange', { headers: { origin }, raw: '{nope' })).status,
    ).toBe(400);
    expect(
      (await call('POST', '/auth/exchange', { headers: { origin }, body: { code, extra: 1 } }))
        .status,
    ).toBe(422);
    expect((await call('POST', '/auth/exchange', { headers: { origin }, body: {} })).status).toBe(
      422,
    );
    expect(
      (
        await call('POST', '/auth/exchange', {
          headers: { origin },
          raw: JSON.stringify({ code: 'x'.repeat(40_000) }),
        })
      ).status,
    ).toBe(429);
    expect((await call('GET', '/auth/exchange')).status).toBe(400);
    expect((await signIn(code)).res.status).toBe(200); // still redeemable by the legitimate page
  });

  it('logout requires Origin and CSRF, then revokes the session server-side', async () => {
    await start();
    const { res, cookie } = await signIn(await mintCode());
    const csrf = res.body.data.csrfToken as string;
    const headers = { cookie: cookie!, origin };
    expect(
      (await call('POST', '/auth/logout', { headers: { cookie: cookie! }, body: {} })).status,
    ).toBe(403);
    expect((await call('POST', '/auth/logout', { headers, body: {} })).status).toBe(403); // no csrf
    expect(
      (
        await call('POST', '/auth/logout', {
          headers: { ...headers, 'x-csrf-token': 'pxf_wrong' },
          body: {},
        })
      ).status,
    ).toBe(403);
    expect((await call('GET', '/auth/session', { headers: { cookie: cookie! } })).status).toBe(200);

    const out = await call('POST', '/auth/logout', {
      headers: { ...headers, 'x-csrf-token': csrf },
      body: {},
    });
    expect(out.status).toBe(200);
    expect((out.headers['set-cookie'] as string[])[0]).toMatch(/Max-Age=0/);
    expect((await call('GET', '/auth/session', { headers: { cookie: cookie! } })).status).toBe(401); // replayed cookie
  });

  it('never writes codes or session tokens to the log', async () => {
    await start();
    const code = await mintCode();
    const { cookie } = await signIn(code);
    await runner.stop();
    const log = readFileSync(join(workspacePaths(root).logsDir, 'runner.log'), 'utf8');
    expect(log).toContain('auth.session.created');
    for (const secret of [code, cookie!.split('=')[1]!, adminKey])
      expect(log).not.toContain(secret);
  });
});

describe('actor switching is test-only', () => {
  it('is denied outside test mode', async () => {
    await start(false);
    const dev = (await admin('POST', '/_admin/users', { displayName: 'Dee', role: 'developer' }))
      .body.data.user;
    const res = await admin('POST', '/_admin/exchange', { as: dev.id });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('PERMISSION_DENIED');
  });

  it('works in test mode, and disabling the persona revokes its live session', async () => {
    await start(true);
    const dev = (await admin('POST', '/_admin/users', { displayName: 'Dee', role: 'developer' }))
      .body.data.user;
    const { res, cookie } = await signIn(await mintCode(dev.id));
    expect(res.body.data.user).toMatchObject({ id: dev.id, roles: ['developer'] });
    expect((await admin('POST', '/_admin/exchange', { as: 'usr_missing' })).status).toBe(404);

    expect((await admin('POST', '/_admin/users/disable', { userId: dev.id })).status).toBe(200);
    expect((await call('GET', '/auth/session', { headers: { cookie: cookie! } })).status).toBe(401);
    expect((await admin('POST', '/_admin/exchange', { as: dev.id })).status).toBe(404);
  });
});
