import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BusinessDatabaseManager,
  backupDatabase,
  backupWorkspace,
  createLogicalDatabase,
  openControlDb,
  openDatabase,
  quoteIdentifier,
  restoreWorkspace,
  type Clock,
} from '../src/index.js';

let dir: string;
let control: DatabaseSync;
let controlPath: string;
let databasesDir: string;
let manager: BusinessDatabaseManager;
let t: number;
const clock: Clock = { now: () => new Date(t) };

async function seed() {
  await manager.run(
    'crm',
    `CREATE TABLE ${quoteIdentifier('customers')} (id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT`,
  );
  await manager.run('crm', `INSERT INTO ${quoteIdentifier('customers')} (id, name) VALUES (?, ?)`, [
    'c1',
    'Ada',
  ]);
  await manager.run('crm', `INSERT INTO ${quoteIdentifier('customers')} (id, name) VALUES (?, ?)`, [
    'c2',
    'Grace',
  ]);
  await manager.run(
    'notes',
    `CREATE TABLE ${quoteIdentifier('note')} (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT`,
  );
  await manager.run('notes', `INSERT INTO ${quoteIdentifier('note')} (id, body) VALUES (?, ?)`, [
    'n1',
    'hello',
  ]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bak-'));
  databasesDir = join(dir, '.platform', 'databases');
  controlPath = join(dir, 'control.sqlite');
  control = openControlDb(controlPath).db;
  t = Date.parse('2026-08-01T00:00:00.000Z');
  control
    .prepare(
      `INSERT INTO workspace_metadata (singleton, workspace_id, environment_id, format_version, created_at)
       VALUES (1, 'ws_backup_demo', 'env_local', 1, ?)`,
    )
    .run('2026-08-01T00:00:00.000Z');
  createLogicalDatabase(control, { alias: 'crm', databasesDir, clock });
  createLogicalDatabase(control, { alias: 'notes', databasesDir, clock });
  manager = new BusinessDatabaseManager({ controlDb: control, databasesDir, clock });
});

afterEach(async () => {
  await manager.closeAll();
  control.close();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

describe('backup / restore', () => {
  it('backs up a single database online and verifies integrity + row counts', async () => {
    await seed();
    const dest = join(dir, 'crm-backup.sqlite');
    const result = await backupDatabase(manager, 'crm', dest);
    expect(result.rowCounts.customers).toBe(2);
    expect(result.pages).toBeGreaterThan(0);
    const copy = openDatabase(dest, { readOnly: true, wal: false });
    expect(copy.prepare('PRAGMA integrity_check').get()).toMatchObject({
      integrity_check: 'ok',
    });
    expect(copy.prepare('SELECT count(*) AS n FROM customers').get()).toMatchObject({ n: 2 });
    copy.close();
  }, 20_000);

  it('workspace backup quiesces writers; mid-transaction work finishes before snapshot', async () => {
    await seed();
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const writer = manager.transaction('crm', async (tx) => {
      tx.run(`INSERT INTO ${quoteIdentifier('customers')} (id, name) VALUES (?, ?)`, [
        'c3',
        'Held',
      ]);
      await hold;
      tx.run(`UPDATE ${quoteIdentifier('customers')} SET name = ? WHERE id = ?`, [
        'Committed',
        'c3',
      ]);
    });

    // Give the writer time to acquire the mutex and insert.
    await new Promise((r) => setTimeout(r, 30));

    const backupDir = join(dir, 'workspace-backup');
    const backupPromise = backupWorkspace({
      controlDb: control,
      controlDbPath: controlPath,
      manager,
      destDir: backupDir,
      writeQuiesce: true,
      clock,
    });

    // Backup waits on writer mutex; release the writer so it can commit, then backup proceeds.
    await new Promise((r) => setTimeout(r, 30));
    release();
    await writer;
    const manifest = await backupPromise;

    expect(manifest.sourceWorkspaceId).toBe('ws_backup_demo');
    expect(manifest.formatVersion).toBe(1);
    expect(manifest.files.some((f) => f.path === 'control.sqlite')).toBe(true);
    expect(manifest.files.filter((f) => f.path.startsWith('databases/'))).toHaveLength(2);
    const crmFile = manifest.files.find(
      (f) => f.path.startsWith('databases/') && f.rowCounts.customers,
    );
    expect(crmFile?.rowCounts.customers).toBe(3);
    expect(existsSync(join(backupDir, 'backup-manifest.json'))).toBe(true);
  }, 30_000);

  it('restore to a new directory opens independently with identical row counts', async () => {
    await seed();
    const backupDir = join(dir, 'ws-bak');
    await backupWorkspace({
      controlDb: control,
      controlDbPath: controlPath,
      manager,
      destDir: backupDir,
      clock,
    });

    const restoredRoot = join(dir, 'restored-workspace');
    const report = restoreWorkspace(backupDir, restoredRoot);
    expect(report.sourceWorkspaceId).toBe('ws_backup_demo');
    expect(report.filesRestored).toBe(3);

    const restoredControl = openControlDb(join(restoredRoot, '.platform', 'control.sqlite'));
    const ws = restoredControl.db.prepare(`SELECT workspace_id FROM workspace_metadata`).get() as {
      workspace_id: string;
    };
    expect(ws.workspace_id).toBe('ws_backup_demo');
    const logicals = restoredControl.db
      .prepare(`SELECT alias FROM logical_databases ORDER BY alias`)
      .all() as Array<{ alias: string }>;
    expect(logicals.map((l) => l.alias)).toEqual(['crm', 'notes']);

    const restoredMgr = new BusinessDatabaseManager({
      controlDb: restoredControl.db,
      databasesDir: join(restoredRoot, '.platform', 'databases'),
      clock,
    });
    const customers = await restoredMgr.all(
      'crm',
      `SELECT name FROM ${quoteIdentifier('customers')} ORDER BY id`,
    );
    expect(customers.map((c) => c.name)).toEqual(['Ada', 'Grace']);
    const notes = await restoredMgr.get(
      'notes',
      `SELECT count(*) AS n FROM ${quoteIdentifier('note')}`,
    );
    expect(Number((notes as { n: number | bigint }).n)).toBe(1);

    await restoredMgr.closeAll();
    restoredControl.db.close();
  }, 30_000);

  it('detects a corrupted backup file (flipped byte) and refuses restore', async () => {
    await seed();
    const backupDir = join(dir, 'ws-bak-corrupt');
    await backupWorkspace({
      controlDb: control,
      controlDbPath: controlPath,
      manager,
      destDir: backupDir,
      clock,
    });
    const files = readdirSync(join(backupDir, 'databases'));
    const target = join(backupDir, 'databases', files[0]!);
    const buf = Buffer.from(readFileSync(target));
    buf[buf.length - 10] = buf[buf.length - 10]! ^ 0xff;
    writeFileSync(target, buf);

    expect(() => restoreWorkspace(backupDir, join(dir, 'should-fail'))).toThrow(PlatformError);
    expect(existsSync(join(dir, 'should-fail'))).toBe(false);
  }, 30_000);

  it('refuses a tampered manifest', async () => {
    await seed();
    const backupDir = join(dir, 'ws-bak-manifest');
    await backupWorkspace({
      controlDb: control,
      controlDbPath: controlPath,
      manager,
      destDir: backupDir,
      clock,
    });
    const manifestPath = join(backupDir, 'backup-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      files: Array<{ sha256: string }>;
    };
    manifest.files[0]!.sha256 = 'sha256:' + '0'.repeat(64);
    writeFileSync(manifestPath, JSON.stringify(manifest));

    expect(() => restoreWorkspace(backupDir, join(dir, 'tampered-out'))).toThrow(PlatformError);
  }, 30_000);

  it('refuses restoring onto an existing non-empty directory', async () => {
    await seed();
    const backupDir = join(dir, 'ws-bak-exist');
    await backupWorkspace({
      controlDb: control,
      controlDbPath: controlPath,
      manager,
      destDir: backupDir,
      clock,
    });
    const target = join(dir, 'existing-ws');
    mkdirSync(target);
    writeFileSync(join(target, 'marker'), 'nope');
    try {
      restoreWorkspace(backupDir, target);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(PlatformError);
      expect((e as PlatformError).code).toBe('CONFLICT');
    }
  }, 30_000);
});
