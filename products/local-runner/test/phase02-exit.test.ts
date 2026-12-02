import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';
import { httpCall } from './http-helpers.js';

/**
 * Phase 02 exit gate, end to end against real processes' worth of behaviour:
 * "runner restarts with persisted workspace, authenticated shell works, revoked and unauthorized calls
 *  fail, a second runner cannot concurrently mutate the same workspace."
 */
let dir: string;
let root: string;
const running: RunningRunner[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'exit02-'));
  root = join(dir, 'ws');
  initWorkspace(root);
});
afterEach(async () => {
  for (const r of running.splice(0)) await r.stop('test-cleanup');
  rmSync(dir, { recursive: true, force: true });
});

async function boot(port = 0) {
  const runner = await startRunner({ root, port, shutdownGraceMs: 300, testMode: true });
  running.push(runner);
  const key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  const admin = (method: string, path: string, body?: unknown) =>
    httpCall(runner.port, method, path, { body, headers: { authorization: `Bearer ${key}` } });
  const signIn = async (as?: string) => {
    const code = (await admin('POST', '/_admin/exchange', as ? { as } : {})).body.data.code;
    const res = await httpCall(runner.port, 'POST', '/auth/exchange', {
      headers: { origin: runner.url },
      body: { code },
    });
    return {
      cookie: (res.headers['set-cookie'] as string[])[0]!.split(';')[0]!,
      csrf: res.body.data.csrfToken as string,
    };
  };
  return { runner, admin, signIn };
}

describe('Phase 02 exit gate', () => {
  it('persists the workspace across restart, keeps the browser session valid, and revocation sticks', async () => {
    const first = await boot();
    const workspaceId = first.runner.workspace.file.workspaceId;
    const persona = (
      await first.admin('POST', '/_admin/users', { displayName: 'Dee', role: 'developer' })
    ).body.data.user;
    const owner = await first.signIn();
    const dee = await first.signIn(persona.id);
    const port = first.runner.port;
    await first.runner.stop();

    // Restart on the same origin: same workspace, same users, sessions survive (they are persisted).
    const second = await boot(port);
    expect(second.runner.workspace.file.workspaceId).toBe(workspaceId);
    expect(second.runner.epoch).toBe(first.runner.epoch + 1);
    const users = (await second.admin('GET', '/_admin/users')).body.data.users;
    expect(users.map((u: { displayName: string }) => u.displayName)).toContain('Dee');
    const ws = await httpCall(port, 'GET', '/api/workspace', { headers: { cookie: owner.cookie } });
    expect(ws.status).toBe(200);
    expect(ws.body.data.workspace.id).toBe(workspaceId);
    expect(
      (await httpCall(port, 'GET', '/api/logs', { headers: { cookie: dee.cookie } })).status,
    ).toBe(200);

    // Revoked and unauthorized calls fail — and stay failed after yet another restart.
    expect(
      (await second.admin('POST', '/_admin/users/disable', { userId: persona.id })).status,
    ).toBe(200);
    expect(
      (await httpCall(port, 'GET', '/api/logs', { headers: { cookie: dee.cookie } })).status,
    ).toBe(401);
    expect((await httpCall(port, 'GET', '/api/workspace')).status).toBe(401);
    await second.runner.stop();
    const third = await boot(port);
    expect(
      (await httpCall(port, 'GET', '/api/logs', { headers: { cookie: dee.cookie } })).status,
    ).toBe(401);
    expect(
      (await httpCall(port, 'GET', '/api/workspace', { headers: { cookie: owner.cookie } })).status,
    ).toBe(200);
    expect(third.runner.epoch).toBe(first.runner.epoch + 2);
  });

  it('a second runner cannot mutate the workspace while the first is up, and the first keeps working', async () => {
    const first = await boot();
    const before = (await first.admin('GET', '/_admin/users')).body.data.users.length;
    await expect(startRunner({ root, port: 0 })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(startRunner({ root, port: 0, testMode: true })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    // The loser must not have touched the admin key or identity data.
    const stillWorks = await first.admin('POST', '/_admin/users', {
      displayName: 'Eve',
      role: 'viewer',
    });
    expect(stillWorks.status).toBe(201);
    expect((await first.admin('GET', '/_admin/users')).body.data.users).toHaveLength(before + 1);
  });
});
