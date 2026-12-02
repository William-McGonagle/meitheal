import { Agent, request } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  initWorkspace,
  probeRunnerLock,
  readRunnerInfo,
  workspacePaths,
} from '@meitheal/adapter-local';
import { fetchHealth, startRunner, type RunningRunner } from '../src/index.js';
import { redact } from '../src/runtime/logger.js';

let dir: string;
let root: string;
const running: RunningRunner[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'run-'));
  root = join(dir, 'ws');
  initWorkspace(root);
});
afterEach(async () => {
  for (const r of running.splice(0)) await r.stop('test-cleanup');
  rmSync(dir, { recursive: true, force: true });
});

const start = async () => {
  const r = await startRunner({ root, shutdownGraceMs: 500 });
  running.push(r);
  return r;
};

function rawGet(port: number, path: string, headers: Record<string, string>, method = 'GET') {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>(
    (resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.end();
    },
  );
}

describe('runner (in-process)', () => {
  it('serves identity-bearing health on loopback only and records itself in advisory info', async () => {
    const r = await start();
    expect(r.url).toBe(`http://127.0.0.1:${r.port}`);
    const health = await fetchHealth(r.port);
    expect(health).toMatchObject({
      ok: true,
      workspaceId: r.workspace.file.workspaceId,
      instanceId: r.instanceId,
      epoch: 1,
    });
    expect(readRunnerInfo(workspacePaths(root))).toMatchObject({
      pid: process.pid,
      port: r.port,
      instanceId: r.instanceId,
    });
    expect(probeRunnerLock(workspacePaths(root)).held).toBe(true);
  });

  it('rejects foreign Host headers (DNS rebinding), unknown paths and wrong methods', async () => {
    const r = await start();
    const own = `127.0.0.1:${r.port}`;
    const evil = await rawGet(r.port, '/healthz', { host: `evil.example:${r.port}` });
    expect(evil.status).toBe(421);
    expect(JSON.parse(evil.body)).toMatchObject({
      ok: false,
      error: { code: 'PERMISSION_DENIED' },
    });
    expect((await rawGet(r.port, '/healthz', { host: `127.0.0.1:1` })).status).toBe(421);
    // Non-API paths fall through to the UI host SPA (ADR-0010 deep-link fallback).
    const missing = await rawGet(r.port, '/nope', { host: own });
    expect(missing.status).toBe(200);
    expect(missing.body).toMatch(/<!DOCTYPE html>|<html/i);
    const post = await rawGet(r.port, '/healthz', { host: own }, 'POST');
    expect(post.status).toBe(405);
    const ok = await rawGet(r.port, '/healthz', { host: `localhost:${r.port}` });
    expect(ok.status).toBe(200);
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(ok.headers['cache-control']).toBe('no-store');
  });

  it('refuses a second runner for the same workspace without disturbing the first', async () => {
    const first = await start();
    await expect(startRunner({ root })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await fetchHealth(first.port)).toMatchObject({ instanceId: first.instanceId });
  });

  it('restarts with the same persisted workspace and a higher fencing epoch', async () => {
    const first = await start();
    const id = first.workspace.file.workspaceId;
    await first.stop();
    expect(probeRunnerLock(workspacePaths(root)).held).toBe(false);
    expect(readRunnerInfo(workspacePaths(root))).toBeUndefined();
    expect(await fetchHealth(first.port, 300)).toBeUndefined();
    const second = await start();
    expect(second.workspace.file.workspaceId).toBe(id);
    expect(second.epoch).toBe(2);
  });

  it('shuts down promptly even with an idle keep-alive connection open', async () => {
    const r = await start();
    const agent = new Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: r.port,
          path: '/healthz',
          agent,
          headers: { host: `127.0.0.1:${r.port}` },
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      );
      req.on('error', reject);
      req.end();
    });
    const t0 = Date.now();
    await r.stop();
    await r.stopped;
    expect(Date.now() - t0).toBeLessThan(3000);
    agent.destroy();
  });

  it('writes structured, redacted logs with private permissions', async () => {
    const r = await start();
    await r.stop();
    const log = readFileSync(join(workspacePaths(root).logsDir, 'runner.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string });
    expect(log.map((l) => l.event)).toEqual(
      expect.arrayContaining(['runner.started', 'runner.stopping', 'runner.stopped']),
    );
    if (process.platform !== 'win32') {
      const { statSync } = await import('node:fs');
      expect(statSync(join(workspacePaths(root).logsDir, 'runner.log')).mode & 0o077).toBe(0);
    }
    expect(existsSync(join(workspacePaths(root).runDir, 'runner.json'))).toBe(false);
  });
});

describe('redact', () => {
  it('masks sensitive keys at any depth and truncates long strings', () => {
    const out = redact({
      ok: 1,
      sessionToken: 'abc',
      nested: { Authorization: 'Bearer x', list: [{ password: 'p', fine: 'y' }] },
      csrf: 'c',
      big: 'x'.repeat(2000),
    }) as Record<string, unknown>;
    expect(out['sessionToken']).toBe('[redacted]');
    expect(out['csrf']).toBe('[redacted]');
    expect((out['nested'] as { Authorization: string }).Authorization).toBe('[redacted]');
    expect(JSON.stringify(out)).not.toContain('Bearer');
    expect((out['big'] as string).length).toBeLessThan(600);
    expect(out['ok']).toBe(1);
  });
});
