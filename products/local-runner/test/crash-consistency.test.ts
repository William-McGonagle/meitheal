/**
 * Phase 17.03 — crash consistency against real processes / injected failures.
 * Never silently delete user data to repair errors.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  initWorkspace,
  probeRunnerLock,
  readRunnerInfo,
  workspacePaths,
} from '@meitheal/adapter-local';
import {
  BusinessDatabaseManager,
  backupWorkspace,
  controlMigrations,
  diagnoseControlDb,
  migrate,
  openControlDb,
  openDatabase,
  upgradeControlDb,
} from '@meitheal/adapter-sqlite';
import { verifyArtifact } from '@meitheal/compiler';
import { buildAppManifest, writeFixtureArtifact } from './artifact-fixture.js';
import { fetchHealth, startRunner, type RunningRunner } from '../src/index.js';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crash-'));
});
afterEach(() => {
  const root = join(dir, 'ws');
  try {
    const info = readRunnerInfo(workspacePaths(root));
    if (info?.pid) {
      try {
        process.kill(info.pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  } catch {
    /* no workspace yet */
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('17.03 crash consistency: control migration interrupt + disk full', () => {
  it('interrupted control migration leaves prior data and resumes', async () => {
    const path = join(dir, 'control.sqlite');
    const older = controlMigrations.slice(0, 3);
    const db = openDatabase(path);
    migrate(db, older);
    db.prepare(
      `INSERT INTO workspace_metadata
       (singleton, workspace_id, environment_id, format_version, name, runner_epoch, created_at)
       VALUES (1, 'ws_test', 'env_test', 1, 't', 0, '2026-01-01T00:00:00.000Z')`,
    ).run();
    db.close();

    const failId = controlMigrations[3]!.id;
    await expect(
      upgradeControlDb({
        path,
        backupDir: join(dir, 'bak-fail'),
        testHooks: { failBeforeCommit: failId },
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });

    const mid = diagnoseControlDb(path);
    expect(mid.kind).toBe('needs-upgrade');
    expect(mid.applied).toEqual(older.map((m) => m.id));

    const check = openDatabase(path, { readOnly: true });
    try {
      expect(check.prepare('SELECT workspace_id FROM workspace_metadata').get()).toMatchObject({
        workspace_id: 'ws_test',
      });
    } finally {
      check.close();
    }

    const ok = await upgradeControlDb({ path, backupDir: join(dir, 'bak-ok') });
    expect(ok.state.pending).toEqual([]);
    expect(diagnoseControlDb(path).kind).toBe('current');
  });

  it('disk-full injection during upgrade does not delete the live control DB', async () => {
    const path = join(dir, 'disk.sqlite');
    const older = controlMigrations.slice(0, 2);
    const db = openDatabase(path);
    migrate(db, older);
    db.close();
    await expect(
      upgradeControlDb({
        path,
        backupDir: join(dir, 'disk-bak'),
        testHooks: { failDiskFullOn: controlMigrations[2]!.id },
      }),
    ).rejects.toMatchObject({
      code: 'RESOURCE_EXHAUSTED',
      details: expect.objectContaining({ reason: 'disk-full' }),
    });
    expect(existsSync(path)).toBe(true);
    expect(diagnoseControlDb(path).applied).toEqual(older.map((m) => m.id));
  });
});

describe('17.03 crash consistency: corrupted artifact', () => {
  it('verifyArtifact refuses tampered trees without deleting the directory', async () => {
    const { manifest, schemas } = await buildAppManifest({
      id: 'crash.app',
      version: '1.0.0',
      grants: [],
    });
    const art = await writeFixtureArtifact({
      outDir: join(dir, 'art'),
      manifest,
      schemas,
    });
    writeFileSync(join(art.dir, 'backend.js'), 'tampered-payload', 'utf8');
    const v = await verifyArtifact(art.dir);
    expect(v.ok).toBe(false);
    expect(existsSync(art.dir)).toBe(true);
    expect(readdirSync(art.dir).length).toBeGreaterThan(0);
  });
});

describe('17.03 crash consistency: lock recovery + unexpected SIGKILL', () => {
  it('SIGKILL of a real child runner releases the lock; next start recovers', async () => {
    const root = join(dir, 'ws');
    initWorkspace(root);
    expect(existsSync(BIN), 'local-runner must be built (dist/bin.js)').toBe(true);

    const started = spawnSync(
      process.execPath,
      [BIN, 'start', '--background', '--workspace', root, '--json'],
      { encoding: 'utf8', timeout: 60_000 },
    );
    expect(started.status, started.stderr + started.stdout).toBe(0);
    const data = JSON.parse(started.stdout) as {
      ok: boolean;
      data: { pid: number; epoch: number; url: string };
    };
    const port = Number(new URL(data.data.url).port);
    expect(await fetchHealth(port, 15_000)).toMatchObject({ ok: true });
    expect(probeRunnerLock(workspacePaths(root)).held).toBe(true);

    process.kill(data.data.pid, 'SIGKILL');
    const deadline = Date.now() + 10_000;
    while (probeRunnerLock(workspacePaths(root)).held && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(probeRunnerLock(workspacePaths(root)).held).toBe(false);

    const runner: RunningRunner = await startRunner({
      root,
      shutdownGraceMs: 300,
      shellDir: null,
    });
    try {
      expect(runner.epoch).toBeGreaterThan(data.data.epoch);
    } finally {
      await runner.stop('test-cleanup');
    }
  }, 90_000);
});

describe('17.03 crash consistency: backup verification + queue interrupt', () => {
  it('workspace backup verifies integrity; queue lease recovers across SIGKILL-style restart', async () => {
    const root = join(dir, 'ws');
    initWorkspace(root);
    const paths = workspacePaths(root);
    const { db } = openControlDb(paths.controlDb);
    const manager = new BusinessDatabaseManager({
      controlDb: db,
      databasesDir: paths.databasesDir,
    });
    const dest = join(dir, 'ws-backup');
    const manifest = await backupWorkspace({
      controlDb: db,
      controlDbPath: paths.controlDb,
      manager,
      destDir: dest,
    });
    expect(manifest.files.length).toBeGreaterThanOrEqual(1);
    const controlCopy = openDatabase(join(dest, 'control.sqlite'), {
      readOnly: true,
      wal: false,
    });
    try {
      expect(controlCopy.prepare('PRAGMA integrity_check').get()).toMatchObject({
        integrity_check: 'ok',
      });
    } finally {
      controlCopy.close();
      await manager.closeAll();
      db.close();
    }

    const runner = await startRunner({
      root,
      shutdownGraceMs: 100,
      testMode: true,
      shellDir: null,
      eventsTestHooks: { autoStart: false, leaseMs: 200 },
    });
    await runner.stop('test-cleanup');

    const again = await startRunner({ root, shutdownGraceMs: 200, shellDir: null });
    try {
      expect(diagnoseControlDb(paths.controlDb).kind).toBe('current');
      await again.events.tickOnce();
    } finally {
      await again.stop('test-cleanup');
    }
  }, 90_000);
});
