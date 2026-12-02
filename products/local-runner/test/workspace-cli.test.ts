import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireRunnerLock, readWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { commands, runCli, type CliIo } from '../src/index.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cli-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function run(argv: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    cwd: () => cwd,
    env: {},
  };
  const code = await runCli(argv, commands, io);
  return { code, out: out.join(''), err: err.join('') };
}

describe('init / status / doctor', () => {
  it('initializes a workspace and reports it from nested directories', async () => {
    const root = join(dir, 'acme');
    const init = await run(['init', 'acme', '--name', 'Acme', '--json'], dir);
    expect(init.code).toBe(0);
    expect(JSON.parse(init.out)).toMatchObject({ ok: true, data: { recovered: false } });
    expect(readWorkspace(root).file.name).toBe('Acme');

    const nested = join(root, 'apps', 'x');
    mkdirSync(nested, { recursive: true });
    const status = await run(['status', '--json'], nested);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.out)).toMatchObject({
      ok: true,
      data: { name: 'Acme', runner: { active: false }, control: { pending: [] } },
    });
  });

  it('refuses to init twice with a structured error and exit 1', async () => {
    await run(['init', 'acme'], dir);
    const again = await run(['init', 'acme', '--json'], dir);
    expect(again.code).toBe(1);
    expect(JSON.parse(again.out)).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
  });

  it('status without a workspace fails clearly; explicit --workspace never walks up', async () => {
    const none = await run(['status'], dir);
    expect(none.code).toBe(1);
    expect(none.err).toContain('No workspace found');
    const root = join(dir, 'acme');
    await run(['init', 'acme'], dir);
    mkdirSync(join(root, 'sub'));
    const explicit = await run(['status', '--workspace', join(root, 'sub')], dir);
    expect(explicit.code).toBe(1);
    expect(explicit.err).toContain('No workspace at');
    const ok = await run(['status', '--workspace', root], '/');
    expect(ok.code).toBe(0);
  });

  it('doctor warns without a workspace, passes with a healthy one, fails on interrupted init', async () => {
    const outside = await run(['doctor', '--json'], dir);
    expect(outside.code).toBe(0);
    expect(
      JSON.parse(outside.out).data.checks.map(
        (c: { id: string; status: string }) => `${c.id}:${c.status}`,
      ),
    ).toContain('workspace:warn');

    const root = join(dir, 'acme');
    await run(['init', 'acme'], dir);
    const healthy = await run(['doctor', '--workspace', root, '--json'], dir);
    expect(healthy.code).toBe(0);
    const ids = JSON.parse(healthy.out).data.checks.map(
      (c: { id: string; status: string }) => `${c.id}:${c.status}`,
    );
    expect(ids).toEqual(
      expect.arrayContaining([
        'sqlite:ok',
        'workspace:ok',
        'init:ok',
        'control-db:ok',
        'runner-lock:ok',
      ]),
    );

    writeFileSync(workspacePaths(root).initMarker, '{}');
    const interrupted = await run(['doctor', '--workspace', root], dir);
    expect(interrupted.code).toBe(1);
    expect(interrupted.out).toContain('interrupted');
  });

  it('status and doctor see an active runner without disturbing its lock', async () => {
    const root = join(dir, 'acme');
    await run(['init', 'acme'], dir);
    const paths = workspacePaths(root);
    const lock = acquireRunnerLock(paths, {
      workspaceId: readWorkspace(root).file.workspaceId,
      instanceId: 'instance-abcdef',
    });
    const status = await run(['status', '--workspace', root, '--json'], dir);
    expect(JSON.parse(status.out).data.runner).toMatchObject({ active: true, pid: process.pid });
    const doctor = await run(['doctor', '--workspace', root], dir);
    expect(doctor.out).toContain('A runner is active');
    expect(lock.info.epoch).toBe(1); // probes do not bump the fencing epoch
    lock.release();
  });
});

describe('built binary', () => {
  it('runs init → status end to end as a real process', () => {
    const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
    expect(existsSync(bin)).toBe(true);
    const init = spawnSync(process.execPath, [bin, 'init', 'ws', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(init.status).toBe(0);
    const status = spawnSync(process.execPath, [bin, 'status', '--json'], {
      cwd: join(dir, 'ws'),
      encoding: 'utf8',
    });
    expect(status.status).toBe(0);
    expect(JSON.parse(status.stdout).data.control.applied).toContain('0001_init');
    const missing = spawnSync(process.execPath, [bin, 'status', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(missing.status).toBe(1);
    expect(JSON.parse(missing.stdout).error.code).toBe('NOT_FOUND');
  }, 30_000); // three real process spawns; the default 5 s budget flakes under parallel load
});
