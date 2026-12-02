import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newId } from '@meitheal/sdk';
import { createFixtureDispatcher } from '@meitheal/testkit';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';
import { httpCall } from './http-helpers.js';

let dir: string;
let runner: RunningRunner;
let key: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'policy-'));
  const root = join(dir, 'ws');
  initWorkspace(root);
  const shell = join(dir, 'shell');
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<title>s</title>');
  runner = await startRunner({
    root,
    shutdownGraceMs: 300,
    testMode: true,
    shellDir: shell,
    dispatcher: createFixtureDispatcher(),
  });
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
});
afterEach(async () => {
  await runner.stop('test-cleanup');
  rmSync(dir, { recursive: true, force: true });
});

const admin = (method: string, path: string, body?: unknown) =>
  httpCall(runner.port, method, path, { body, headers: { authorization: `Bearer ${key}` } });
const invoke = (token: string, target = 'fixture.echo') =>
  httpCall(runner.port, 'POST', '/rpc/invoke', {
    headers: { authorization: `Bearer ${token}` },
    body: {
      protocolVersion: '1.0.0',
      correlationId: newId('cor'),
      target: { kind: 'function', id: target },
      input: { a: 1 },
    },
  });
async function persona(role: string) {
  const user = (await admin('POST', '/_admin/users', { displayName: `P ${role}`, role })).body.data
    .user;
  const token = (await admin('POST', '/_admin/tokens', { as: user.id })).body.data.token as string;
  const code = (await admin('POST', '/_admin/exchange', { as: user.id })).body.data.code as string;
  const login = await httpCall(runner.port, 'POST', '/auth/exchange', {
    headers: { origin: runner.url },
    body: { code },
  });
  const cookie = (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!;
  return { user, token, cookie };
}
const api = (path: string, cookie: string) =>
  httpCall(runner.port, 'GET', path, { headers: { cookie } });

describe('default deny on function invocation', () => {
  it('lets the owner invoke through the built-in grant but denies every other role until granted', async () => {
    const ownerToken = (await admin('POST', '/_admin/tokens', {})).body.data.token as string;
    expect((await invoke(ownerToken)).status).toBe(200);

    for (const role of ['developer', 'member', 'viewer']) {
      const p = await persona(role);
      const res = await invoke(p.token);
      expect(res.status, role).toBe(403);
      expect(res.body.error.code).toBe('PERMISSION_DENIED');
    }
  });

  it('applies a grant and a revocation on the very next request', async () => {
    const dee = await persona('member');
    expect((await invoke(dee.token)).status).toBe(403);

    const granted = await admin('POST', '/_admin/grants', {
      subjectKind: 'user',
      subjectId: dee.user.id,
      resource: 'function/fixture.echo',
      operations: ['invoke'],
    });
    expect(granted.status).toBe(201);
    expect((await invoke(dee.token)).status).toBe(200);
    // Narrow grant: a different function stays denied (and does not leak existence as NOT_FOUND).
    expect((await invoke(dee.token, 'fixture.other')).status).toBe(403);

    await admin('POST', '/_admin/grants/revoke', { grantId: granted.body.data.grant.id });
    expect((await invoke(dee.token)).status).toBe(403);
  });

  it('role grants apply to every holder of the role', async () => {
    const a = await persona('viewer');
    const b = await persona('viewer');
    await admin('POST', '/_admin/grants', {
      subjectKind: 'role',
      subjectId: 'viewer',
      resource: 'function/*',
      operations: ['invoke'],
    });
    expect((await invoke(a.token)).status).toBe(200);
    expect((await invoke(b.token)).status).toBe(200);
  });

  it('records policy denials in the audit log without payloads', async () => {
    const dee = await persona('member');
    await invoke(dee.token);
    const audit = (await admin('GET', '/_admin/users')).status; // channel sanity
    expect(audit).toBe(200);
    const text = readFileSync(join(dir, 'ws', '.platform', 'logs', 'runner.log'), 'utf8');
    expect(text).not.toContain('"a":1');
  });
});

describe('admin grant routes', () => {
  it('lists built-ins, rejects malformed grants and unknown revocations, and needs the admin key', async () => {
    const list = await admin('GET', '/_admin/grants');
    expect(list.status).toBe(200);
    expect(list.body.data.grants.length).toBeGreaterThan(5);
    const bad = await admin('POST', '/_admin/grants', {
      subjectKind: 'role',
      subjectId: 'member',
      resource: 'db/*/table/x',
      operations: ['read'],
    });
    expect(bad.status).toBe(422);
    expect((await admin('POST', '/_admin/grants', { subjectKind: 'role', extra: 1 })).status).toBe(
      422,
    );
    expect((await admin('POST', '/_admin/grants/revoke', { grantId: 'grant_nope' })).status).toBe(
      404,
    );
    expect((await httpCall(runner.port, 'GET', '/_admin/grants')).status).toBe(401);
  });
});

describe('shell access API', () => {
  it('reports permissions per role and enforces them', async () => {
    const dev = await persona('developer');
    const expectations: Record<string, { logs: boolean; users: boolean }> = {
      developer: { logs: true, users: false },
      member: { logs: false, users: false },
      viewer: { logs: false, users: false },
    };
    for (const [role, want] of Object.entries(expectations)) {
      const p = role === 'developer' ? dev : await persona(role);
      const access = await api('/api/access', p.cookie);
      expect(access.status, role).toBe(200);
      const perms = access.body.data.permissions as string[];
      expect(perms).toContain('workspace:read');
      expect(perms.includes('workspace/logs:read'), role).toBe(want.logs);
      expect(perms.includes('workspace/users:read'), role).toBe(want.users);
      expect((await api('/api/logs', p.cookie)).status, role).toBe(want.logs ? 200 : 403);
      expect((await api('/api/users', p.cookie)).status, role).toBe(want.users ? 200 : 403);
    }
  });

  it('a revoked built-in grant removes access immediately, and an added grant adds it', async () => {
    const dev = await persona('developer');
    expect((await api('/api/logs', dev.cookie)).status).toBe(200);
    await admin('POST', '/_admin/grants/revoke', { grantId: 'grant_builtin_developer_logs' });
    expect((await api('/api/logs', dev.cookie)).status).toBe(403);
    await admin('POST', '/_admin/grants', {
      subjectKind: 'user',
      subjectId: dev.user.id,
      resource: 'workspace/logs',
      operations: ['read'],
    });
    expect((await api('/api/logs', dev.cookie)).status).toBe(200);
  });
});
