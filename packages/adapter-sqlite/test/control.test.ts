import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  controlMigrations,
  inspectControlDb,
  migrate,
  migrationState,
  openControlDb,
  openDatabase,
  type Migration,
} from '../src/index.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ctl-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const TS = '2026-01-01T00:00:00.000Z';

describe('openDatabase', () => {
  it('refuses in-memory and URI paths', () => {
    for (const p of [':memory:', '', 'file:x.db?mode=memory']) {
      expect(() => openDatabase(p)).toThrowError(/real files/);
    }
  });

  it('enforces foreign keys, WAL and busy timeout', () => {
    const db = openDatabase(join(dir, 'x.sqlite'));
    expect(db.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
    expect(db.prepare('PRAGMA busy_timeout').get()).toMatchObject({ timeout: 5000 });
    db.close();
  });
});

describe('control database migrations', () => {
  it('creates the schema, seeds roles, and is idempotent across restarts', () => {
    const path = join(dir, 'control.sqlite');
    const first = openControlDb(path);
    expect(first.state.pending).toEqual([]);
    expect(first.state.applied).toEqual(controlMigrations.map((m) => m.id));
    const tables = first.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => (r as { name: string }).name);
    for (const required of [
      'workspace_metadata',
      'users',
      'roles',
      'role_assignments',
      'sessions',
      'principals',
      'grants',
      'logical_databases',
      'schema_versions',
      'schema_deployments',
      'migration_runs',
      'migration_steps',
      'migration_sets',
      'app_versions',
      'installations',
      'functions',
      'interface_versions',
      'extensions',
      'releases',
      'active_release',
      'audit_records',
      'function_idempotency',
    ]) {
      expect(tables, required).toContain(required);
    }
    expect(
      first.db
        .prepare('SELECT name FROM roles ORDER BY name')
        .all()
        .map((r) => (r as { name: string }).name),
    ).toEqual(['developer', 'member', 'owner', 'viewer']);
    first.db.close();

    const second = openControlDb(path); // simulated restart
    expect(second.state.applied).toHaveLength(controlMigrations.length);
    expect(second.db.prepare('SELECT count(*) AS n FROM _migrations').get()).toMatchObject({
      n: controlMigrations.length,
    });
    expect(second.db.prepare('PRAGMA integrity_check').get()).toMatchObject({
      integrity_check: 'ok',
    });
    expect(second.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    second.db.close();
  });

  it('inspects read-only without migrating', () => {
    const path = join(dir, 'control.sqlite');
    openControlDb(path).db.close();
    expect(inspectControlDb(path).pending).toEqual([]);
  });

  it('detects checksum drift and newer databases, and never repairs them', () => {
    const path = join(dir, 'c.sqlite');
    const m1: Migration = { id: '0001_a', sql: 'CREATE TABLE a (x INTEGER) STRICT;' };
    const m2: Migration = { id: '0002_b', sql: 'CREATE TABLE b (x INTEGER) STRICT;' };
    const db = openDatabase(path);
    migrate(db, [m1, m2]);
    expect(() =>
      migrate(db, [{ ...m1, sql: 'CREATE TABLE a (x INTEGER, y TEXT) STRICT;' }, m2]),
    ).toThrowError(/drift/);
    expect(() => migrate(db, [m1])).toThrowError(/newer runner/);
    expect(() => migrationState(db, [m1, { id: '0002_other', sql: m2.sql }])).toThrowError(
      /newer runner/,
    );
    db.close();
  });

  it('rolls a failing migration back completely and keeps earlier ones', () => {
    const path = join(dir, 'c.sqlite');
    const ok: Migration = { id: '0001_ok', sql: 'CREATE TABLE ok (x INTEGER) STRICT;' };
    const bad: Migration = {
      id: '0002_bad',
      sql: 'CREATE TABLE half (x INTEGER) STRICT; INSERT INTO nope VALUES (1);',
    };
    const db = openDatabase(path);
    expect(() => migrate(db, [ok, bad])).toThrowError(/0002_bad failed/);
    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => (r as { name: string }).name);
    expect(names).toContain('ok');
    expect(names).not.toContain('half');
    expect(migrationState(db, [ok, bad]).pending).toEqual(['0002_bad']);
    db.close();
  });

  it('rejects malformed or unordered migration lists', () => {
    const db = openDatabase(join(dir, 'c.sqlite'));
    expect(() => migrate(db, [{ id: 'bad id', sql: '' }])).toThrow();
    expect(() =>
      migrate(db, [
        { id: '0002_a', sql: '' },
        { id: '0001_b', sql: '' },
      ]),
    ).toThrow();
    db.close();
  });
});

describe('control schema invariants', () => {
  const setup = () => openControlDb(join(dir, 'control.sqlite')).db;

  it('keeps published schema versions immutable but allows draft edits', () => {
    const db = setup();
    const ins = (status: string, v: string) =>
      db
        .prepare(
          'INSERT INTO schema_versions (schema_id, version, definition_digest, definition_json, status, created_at) VALUES (?,?,?,?,?,?)',
        )
        .run('crm.customers', v, 'sha256:aa', '{}', status, TS);
    ins('draft', '1.0.0');
    ins('published', '0.9.0');
    db.prepare(
      "UPDATE schema_versions SET definition_json='{\"a\":1}' WHERE version='1.0.0'",
    ).run();
    expect(() =>
      db.prepare("UPDATE schema_versions SET definition_json='{}' WHERE version='0.9.0'").run(),
    ).toThrowError(/immutable/);
    expect(() =>
      db.prepare("DELETE FROM schema_versions WHERE version='0.9.0'").run(),
    ).toThrowError(/immutable/);
    db.close();
  });

  it('keeps audit records append-only', () => {
    const db = setup();
    db.prepare(
      "INSERT INTO audit_records (at, actor_kind, action, outcome) VALUES (?, 'system', 'test', 'success')",
    ).run(TS);
    expect(() => db.exec("UPDATE audit_records SET action='x'")).toThrowError(/append-only/);
    expect(() => db.exec('DELETE FROM audit_records')).toThrowError(/append-only/);
    db.close();
  });

  it('keeps app versions immutable and enforces one live installation per app', () => {
    const db = setup();
    db.prepare(
      "INSERT INTO app_versions (app_id, version, artifact_digest, manifest_json, created_at, manifest_digest) VALUES ('notes','1.0.0','sha256:bb','{}',?,NULL)",
    ).run(TS);
    expect(() => db.exec("UPDATE app_versions SET artifact_digest='sha256:cc'")).toThrowError(
      /immutable/,
    );
    db.prepare("INSERT INTO principals VALUES ('p1','app','notes',?,NULL)").run(TS);
    db.prepare("INSERT INTO installations VALUES ('i1','notes','1.0.0','p1','active','{}',?)").run(
      TS,
    );
    expect(() =>
      db
        .prepare("INSERT INTO installations VALUES ('i2','notes','1.0.0','p1','active','{}',?)")
        .run(TS),
    ).toThrowError(/UNIQUE/);
    db.exec("UPDATE installations SET status='uninstalled' WHERE id='i1'");
    db.prepare("INSERT INTO installations VALUES ('i2','notes','1.0.0','p1','active','{}',?)").run(
      TS,
    );
    db.close();
  });

  it('enforces foreign keys and rejects invalid JSON and aliases', () => {
    const db = setup();
    expect(() =>
      db.prepare("INSERT INTO role_assignments VALUES ('nobody','role_owner',?)").run(TS),
    ).toThrowError(/FOREIGN KEY/);
    expect(() =>
      db
        .prepare(
          "INSERT INTO grants VALUES ('g','role','role_owner','r','not json',NULL,NULL,?,'u',NULL)",
        )
        .run(TS),
    ).toThrowError(/CHECK/);
    for (const alias of ['../crm', 'Crm', 'a b', '1abc', 'a.sqlite']) {
      expect(() =>
        db
          .prepare("INSERT INTO logical_databases VALUES (?, ?, ?, 'active', ?)")
          .run(`db_${alias.length}`, alias, `f${alias.length}.sqlite`, TS),
      ).toThrowError(/CHECK/);
    }
    expect(() =>
      db
        .prepare("INSERT INTO logical_databases VALUES ('d1','crm','../../etc/passwd','active',?)")
        .run(TS),
    ).toThrowError(/CHECK/);
    db.prepare("INSERT INTO logical_databases VALUES ('d1','crm','db_d1.sqlite','active',?)").run(
      TS,
    );
    db.close();
  });

  it('keeps release snapshots immutable and moves the active pointer atomically', () => {
    const db = setup();
    db.prepare("INSERT INTO releases VALUES ('r1',NULL,'{}','sha256:dd','prepared',?,NULL)").run(
      TS,
    );
    expect(() => db.exec('UPDATE releases SET snapshot_json=\'{"x":1}\'')).toThrowError(
      /immutable/,
    );
    db.exec("UPDATE releases SET state='active', activated_at='2026-01-01T00:00:00.000Z'");
    db.exec("INSERT INTO active_release VALUES (1,'r1')");
    expect(() => db.exec("INSERT INTO active_release VALUES (2,'r1')")).toThrowError(/CHECK/);
    expect(() => db.exec('DELETE FROM releases')).toThrowError(/retained/);
    db.close();
  });
});
