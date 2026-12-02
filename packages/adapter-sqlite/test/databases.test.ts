import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createLogicalDatabase,
  getLogicalDatabase,
  listLogicalDatabases,
  openControlDb,
  retireLogicalDatabase,
  type Clock,
} from '../src/index.js';

let dir: string;
let db: DatabaseSync;
let databasesDir: string;
let t: number;
const clock: Clock = { now: () => new Date(t) };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbs-'));
  databasesDir = join(dir, '.platform', 'databases');
  db = openControlDb(join(dir, 'control.sqlite')).db;
  t = Date.parse('2026-06-01T12:00:00.000Z');
  db.prepare(
    `INSERT INTO workspace_metadata (singleton, workspace_id, environment_id, format_version, created_at)
     VALUES (1, 'ws_test', 'env_local', 1, ?)`,
  ).run('2026-06-01T12:00:00.000Z');
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('logical database registry', () => {
  it('creates a database with stable id/filename unrelated to alias', () => {
    const created = createLogicalDatabase(db, { alias: 'crm', databasesDir, clock });
    expect(created.alias).toBe('crm');
    expect(created.id).toMatch(/^db_[a-f0-9]{32}$/);
    expect(created.filename).toBe(`${created.id}.sqlite`);
    expect(created.filename.includes('crm')).toBe(false);
    expect(created.status).toBe('active');
    const st = statSync(join(databasesDir, created.filename));
    expect(st.isFile()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
    expect(statSync(databasesDir).mode & 0o777).toBe(0o700);
    expect(getLogicalDatabase(db, 'crm')?.id).toBe(created.id);
    expect(getLogicalDatabase(db, created.id)?.alias).toBe('crm');
  });

  it('lists databases and retires without deleting the file', () => {
    const a = createLogicalDatabase(db, { alias: 'notes', databasesDir, clock });
    createLogicalDatabase(db, { alias: 'billing', databasesDir, clock });
    expect(
      listLogicalDatabases(db)
        .map((d) => d.alias)
        .sort(),
    ).toEqual(['billing', 'notes']);
    const retired = retireLogicalDatabase(db, 'notes', clock);
    expect(retired.status).toBe('retired');
    expect(statSync(join(databasesDir, a.filename)).isFile()).toBe(true);
    expect(getLogicalDatabase(db, 'notes')?.status).toBe('retired');
    expect(retireLogicalDatabase(db, a.id, clock).status).toBe('retired');
  });

  it('rejects duplicate aliases with CONFLICT', () => {
    createLogicalDatabase(db, { alias: 'crm', databasesDir, clock });
    try {
      createLogicalDatabase(db, { alias: 'crm', databasesDir, clock });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(PlatformError);
      expect((e as PlatformError).code).toBe('CONFLICT');
    }
  });

  it('rejects hostile aliases and never interprets them as paths', () => {
    const hostile = [
      '../x',
      'a/b',
      'a\\b',
      'Crm',
      'UPPER',
      'a b',
      '1abc',
      'a.sqlite',
      'a\u0000b',
      'café',
      'x'.repeat(49),
      '',
      '.',
      '..',
      '/etc/passwd',
    ];
    for (const alias of hostile) {
      expect(() => createLogicalDatabase(db, { alias, databasesDir, clock }), alias).toThrow(
        PlatformError,
      );
    }
    writeFileSync(join(dir, 'escape.sqlite'), 'nope');
    createLogicalDatabase(db, { alias: 'okdb', databasesDir, clock });
    const names = readdirSync(databasesDir);
    expect(names.every((n) => n.startsWith('db_') && n.endsWith('.sqlite'))).toBe(true);
    expect(readdirSync(dir).includes('escape.sqlite')).toBe(true);
  });

  it('writes an audit record on create and retire', () => {
    const created = createLogicalDatabase(db, { alias: 'auditdb', databasesDir, clock });
    const rows = db
      .prepare(`SELECT action, resource, outcome FROM audit_records ORDER BY seq`)
      .all() as Array<{ action: string; resource: string; outcome: string }>;
    expect(rows.some((r) => r.action === 'database.create' && r.resource === created.id)).toBe(
      true,
    );
    retireLogicalDatabase(db, created.alias, clock);
    const after = db
      .prepare(`SELECT action FROM audit_records WHERE action = 'database.retire'`)
      .all();
    expect(after).toHaveLength(1);
  });

  it('getLogicalDatabase returns undefined for unknown ids', () => {
    expect(getLogicalDatabase(db, 'missing')).toBeUndefined();
    expect(getLogicalDatabase(db, '')).toBeUndefined();
  });

  it('retire of unknown database throws NOT_FOUND', () => {
    try {
      retireLogicalDatabase(db, 'nope', clock);
      expect.unreachable();
    } catch (e) {
      expect((e as PlatformError).code).toBe('NOT_FOUND');
    }
  });
});
