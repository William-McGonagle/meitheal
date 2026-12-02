import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CONTROL_SCHEMA_VERSION,
  controlMigrations,
  diagnoseControlDb,
  migrate,
  openControlDb,
  openControlDbWithUpgrade,
  openDatabase,
  upgradeControlDb,
  type Migration,
} from '../src/index.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ctl-up-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('control upgrade (17.08)', () => {
  it('reports current for a freshly opened control DB', () => {
    const path = join(dir, 'control.sqlite');
    openControlDb(path).db.close();
    const d = diagnoseControlDb(path);
    expect(d.kind).toBe('current');
    expect(d.supportedVersion).toBe(CONTROL_SCHEMA_VERSION);
    expect(d.pending).toEqual([]);
    expect(d.applied).toEqual(controlMigrations.map((m) => m.id));
  });

  it('upgrades a workspace created at an older schema version with backup', async () => {
    const path = join(dir, 'control.sqlite');
    const older = controlMigrations.slice(0, 4);
    const db = openDatabase(path);
    migrate(db, older);
    db.close();

    expect(diagnoseControlDb(path).kind).toBe('needs-upgrade');
    expect(diagnoseControlDb(path).pending[0]).toBe(controlMigrations[4]!.id);

    const backupDir = join(dir, 'backup');
    const result = await upgradeControlDb({ path, backupDir });
    expect(result.backedUp).toBe(true);
    expect(result.backupPath).toBe(join(backupDir, 'control.sqlite'));
    expect(existsSync(result.backupPath!)).toBe(true);
    expect(result.state.pending).toEqual([]);
    expect(result.state.applied).toEqual(controlMigrations.map((m) => m.id));

    // Backup is the pre-upgrade schema (older migration count).
    const backup = openDatabase(result.backupPath!, { readOnly: true, wal: false });
    try {
      const n = (backup.prepare('SELECT count(*) AS n FROM _migrations').get() as { n: number }).n;
      expect(n).toBe(older.length);
    } finally {
      backup.close();
    }
    expect(diagnoseControlDb(path).kind).toBe('current');
  });

  it('refuses newer-than-supported with structured CONFLICT details', async () => {
    const path = join(dir, 'control.sqlite');
    openControlDb(path).db.close();
    const db = openDatabase(path);
    db.prepare(`INSERT INTO _migrations (id, checksum, applied_at) VALUES (?, ?, ?)`).run(
      '0099_from_future',
      'sha256:deadbeef',
      '2026-01-01T00:00:00.000Z',
    );
    db.close();

    const d = diagnoseControlDb(path);
    expect(d.kind).toBe('newer-than-supported');
    expect(d.details?.reason).toBe('newer-database');

    await expect(upgradeControlDb({ path, backupDir: join(dir, 'b') })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: expect.objectContaining({ reason: 'newer-database' }),
    });

    await expect(
      openControlDbWithUpgrade(path, { backupDir: join(dir, 'backups') }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      details: expect.objectContaining({ reason: 'newer-database' }),
    });
  });

  it('rolls back an interrupted migration and resumes without deleting data', () => {
    const path = join(dir, 'c.sqlite');
    const ok: Migration = { id: '0001_ok', sql: 'CREATE TABLE ok (x INTEGER) STRICT;' };
    const mid: Migration = {
      id: '0002_mid',
      sql: 'CREATE TABLE mid (x INTEGER) STRICT; INSERT INTO mid (x) VALUES (1);',
    };
    const last: Migration = { id: '0003_last', sql: 'CREATE TABLE last (x INTEGER) STRICT;' };
    const db = openDatabase(path);
    expect(() =>
      migrate(db, [ok, mid, last], () => new Date(), { failBeforeCommit: '0002_mid' }),
    ).toThrow(/Injected failure before commit/);
    expect(migrationIds(db)).toEqual(['0001_ok']);
    expect(tableNames(db)).toContain('ok');
    expect(tableNames(db)).not.toContain('mid');

    // Resume completes without wiping prior data.
    const state = migrate(db, [ok, mid, last]);
    expect(state.applied).toEqual(['0001_ok', '0002_mid', '0003_last']);
    expect(tableNames(db)).toEqual(expect.arrayContaining(['ok', 'mid', 'last']));
    db.close();
  });

  it('simulates disk-full and leaves earlier migrations intact', () => {
    const path = join(dir, 'disk.sqlite');
    const a: Migration = { id: '0001_a', sql: 'CREATE TABLE a (x INTEGER) STRICT;' };
    const b: Migration = { id: '0002_b', sql: 'CREATE TABLE b (x INTEGER) STRICT;' };
    const db = openDatabase(path);
    expect(() => migrate(db, [a, b], () => new Date(), { failDiskFullOn: '0002_b' })).toThrow(
      /disk full/,
    );
    expect(migrationIds(db)).toEqual(['0001_a']);
    expect(tableNames(db)).toContain('a');
    expect(tableNames(db)).not.toContain('b');
    db.close();
  });

  it('openControlDbWithUpgrade backs up when pending then opens', async () => {
    const path = join(dir, 'control.sqlite');
    const older = controlMigrations.slice(0, 3);
    const db0 = openDatabase(path);
    migrate(db0, older);
    db0.close();
    const backups = join(dir, 'backups');
    const opened = await openControlDbWithUpgrade(path, { backupDir: backups });
    expect(opened.upgrade?.backedUp).toBe(true);
    expect(opened.state.pending).toEqual([]);
    opened.db.close();
  });
});

function migrationIds(db: ReturnType<typeof openDatabase>): string[] {
  return (db.prepare('SELECT id FROM _migrations ORDER BY id').all() as Array<{ id: string }>).map(
    (r) => r.id,
  );
}

function tableNames(db: ReturnType<typeof openDatabase>): string[] {
  return (
    db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
}
