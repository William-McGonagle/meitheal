import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireRunnerLock,
  initWorkspace,
  probeRunnerLock,
  readRunnerInfo,
  readWorkspace,
  workspacePaths,
} from '@meitheal/adapter-local';
import { fetchHealth } from '../src/index.js';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
let dir: string;
let root: string;
const spawned: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'proc-'));
  root = join(dir, 'ws');
  initWorkspace(root);
});
afterEach(() => {
  for (const c of spawned.splice(0)) c.kill('SIGKILL');
  const info = readRunnerInfo(workspacePaths(root));
  if (info) {
    try {
      process.kill(info.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

const cli = (args: string[]) => {
  const r = spawnSync(process.execPath, [BIN, ...args, '--workspace', root], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const json = (s: string) =>
  JSON.parse(s) as {
    ok: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; details?: Record<string, unknown> };
  };

describe('runner lifecycle across real processes', () => {
  it('start --background → status/health → duplicate refused → stop', async () => {
    const started = cli(['start', '--background', '--json']);
    expect(started.code, started.err + started.out).toBe(0);
    const data = json(started.out).data as { url: string; pid: number; epoch: number };
    expect(data.epoch).toBe(1);

    const port = Number(new URL(data.url).port);
    expect(await fetchHealth(port, 15_000)).toMatchObject({
      ok: true,
      workspaceId: readWorkspace(root).file.workspaceId,
    });
    const status = json(cli(['status', '--json']).out).data as {
      runner: { active: boolean; pid: number; port: number };
    };
    expect(status.runner).toMatchObject({ active: true, pid: data.pid, port });

    const dup = cli(['start', '--background', '--json']);
    expect(dup.code).toBe(1);
    expect(json(dup.out).error?.code).toBe('CONFLICT');
    const dupFg = cli(['start', '--json']);
    expect(dupFg.code).toBe(1);
    expect(json(dupFg.out).error?.code).toBe('CONFLICT');
    expect(await fetchHealth(port, 30_000)).toBeDefined(); // original unaffected

    const stop = cli(['stop', '--json']);
    expect(stop.code, stop.err + stop.out).toBe(0);
    expect(json(stop.out).data).toMatchObject({ wasRunning: true, pid: data.pid });
    expect(probeRunnerLock(workspacePaths(root)).held).toBe(false);
    expect(await fetchHealth(port, 1_000)).toBeUndefined();
    expect(json(cli(['stop', '--json']).out).data).toMatchObject({ wasRunning: false });
  }, 120_000);

  it('recovers from a SIGKILLed runner: no stale lock, new epoch, new pid', async () => {
    const first = json(cli(['start', '--background', '--json']).out).data as { pid: number };
    process.kill(first.pid, 'SIGKILL');
    // Wait for the OS to release the lock.
    const deadline = Date.now() + 5000;
    while (probeRunnerLock(workspacePaths(root)).held && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50));
    expect(probeRunnerLock(workspacePaths(root)).held).toBe(false);
    const status = json(cli(['status', '--json']).out).data as { runner: { active: boolean } };
    expect(status.runner.active).toBe(false);

    const second = cli(['start', '--background', '--json']);
    expect(second.code, second.err + second.out).toBe(0);
    const data = json(second.out).data as { pid: number; epoch: number };
    expect(data.pid).not.toBe(first.pid);
    expect(data.epoch).toBe(2);
    expect(cli(['stop']).code).toBe(0);
  }, 60_000);

  it('foreground start shuts down gracefully on SIGTERM and logs it', async () => {
    const child = spawn(process.execPath, [BIN, 'start', '--workspace', root], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    spawned.push(child);
    await new Promise<void>((resolve, reject) => {
      child.stdout?.on('data', (d: Buffer) => d.toString().includes('listening on') && resolve());
      child.on('exit', (code) => reject(new Error(`exited early ${code}`)));
    });
    const exit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    child.kill('SIGTERM');
    expect(await exit).toBe(0);
    expect(probeRunnerLock(workspacePaths(root)).held).toBe(false);
    const log = readFileSync(join(workspacePaths(root).logsDir, 'runner.log'), 'utf8');
    expect(log).toContain('runner.stopped');
  }, 30_000);

  it('logs command prints recent lines', async () => {
    cli(['start', '--background']);
    cli(['stop']);
    const logs = cli(['logs', '--lines', '3', '--json']);
    expect(logs.code).toBe(0);
    const lines = (json(logs.out).data as { lines: string[] }).lines;
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(cli(['logs', '--lines', '0']).code).toBe(2);
  }, 60_000);

  it('refuses to signal a lock holder whose identity cannot be verified', async () => {
    const lock = acquireRunnerLock(workspacePaths(root), {
      workspaceId: readWorkspace(root).file.workspaceId,
      instanceId: 'unverifiable-1',
    });
    const r = cli(['stop', '--json']); // holder is this very process; info has no port -> must not signal
    expect(r.code).toBe(1);
    expect(json(r.out).error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'unverified-runner' },
    });
    lock.release();
    expect(existsSync(BIN)).toBe(true);
  }, 30_000);
});
