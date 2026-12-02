import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertNotDatabaseSync,
  BusinessDatabaseManager,
  createLogicalDatabase,
  openControlDb,
  quoteIdentifier,
  type Clock,
} from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));

let dir: string;
let control: DatabaseSync;
let databasesDir: string;
let manager: BusinessDatabaseManager;
let t: number;
const clock: Clock = { now: () => new Date(t) };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bdb-'));
  databasesDir = join(dir, '.platform', 'databases');
  control = openControlDb(join(dir, 'control.sqlite')).db;
  t = Date.parse('2026-06-01T12:00:00.000Z');
  control
    .prepare(
      `INSERT INTO workspace_metadata (singleton, workspace_id, environment_id, format_version, created_at)
       VALUES (1, 'ws_bdb', 'env_local', 1, ?)`,
    )
    .run('2026-06-01T12:00:00.000Z');
  createLogicalDatabase(control, { alias: 'crm', databasesDir, clock });
  createLogicalDatabase(control, { alias: 'notes', databasesDir, clock });
  manager = new BusinessDatabaseManager({
    controlDb: control,
    databasesDir,
    clock,
    limits: {
      busyTimeoutMs: 300,
      maxStatementsPerTransaction: 50,
      defaultTransactionTimeoutMs: 5_000,
    },
  });
});

afterEach(async () => {
  await manager.closeAll();
  control.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('quoteIdentifier', () => {
  it('quotes keywords and rejects hostile names', () => {
    expect(quoteIdentifier('select')).toBe('"select"');
    expect(quoteIdentifier('orders')).toBe('"orders"');
    expect(quoteIdentifier('_x')).toBe('"_x"');
    expect(() => quoteIdentifier('')).toThrow(PlatformError);
    expect(() => quoteIdentifier('a\0b')).toThrow(PlatformError);
    expect(() => quoteIdentifier('a"b')).toThrow(PlatformError);
    expect(() => quoteIdentifier('a-b')).toThrow(PlatformError);
    expect(() => quoteIdentifier('a b')).toThrow(PlatformError);
    expect(() => quoteIdentifier('x'.repeat(65))).toThrow(PlatformError);
  });
});

describe('BusinessDatabaseManager SQL gateway', () => {
  it('lazily opens one connection, caches it, and never returns DatabaseSync', async () => {
    const opened = manager.open('crm');
    expect(opened.alias).toBe('crm');
    assertNotDatabaseSync(opened);
    assertNotDatabaseSync(opened.path);
    const again = manager.open(opened.id);
    expect(again.id).toBe(opened.id);
    expect(manager.listOpen()).toHaveLength(1);

    await manager.run(
      'crm',
      `CREATE TABLE ${quoteIdentifier('customers')} (id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT`,
    );
    await manager.run(
      'crm',
      `INSERT INTO ${quoteIdentifier('customers')} (id, name) VALUES (?, ?)`,
      ['c1', 'Ada'],
    );
    const row = await manager.get(
      'crm',
      `SELECT name FROM ${quoteIdentifier('customers')} WHERE id = ?`,
      ['c1'],
    );
    expect(row).toEqual({ name: 'Ada' });
    assertNotDatabaseSync(row);
    const all = await manager.all('crm', `SELECT id FROM ${quoteIdentifier('customers')}`);
    assertNotDatabaseSync(all);
    assertNotDatabaseSync(all[0]);
  });

  it('rejects undefined bind params, multi-statements, and ATTACH', async () => {
    await expect(manager.run('crm', 'SELECT ?', [undefined])).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    await expect(manager.run('crm', 'SELECT 1; SELECT 2')).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    await expect(
      manager.run('crm', `ATTACH DATABASE '${join(dir, 'other.sqlite')}' AS other`),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(manager.run('crm', 'DETACH other')).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
  });

  it('rejects oversized statements', async () => {
    const long = `SELECT ${'1'.repeat(200)}`;
    const tight = new BusinessDatabaseManager({
      controlDb: control,
      databasesDir,
      clock,
      limits: { maxStatementLength: 50 },
    });
    await expect(tight.run('crm', long)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await tight.closeAll();
  });

  it('rolls back transactions and enforces statement / deadline bounds', async () => {
    await manager.run(
      'crm',
      `CREATE TABLE ${quoteIdentifier('t')} (id INTEGER PRIMARY KEY, v TEXT) STRICT`,
    );
    await expect(
      manager.transaction('crm', (tx) => {
        tx.run(`INSERT INTO ${quoteIdentifier('t')} (v) VALUES (?)`, ['a']);
        throw new Error('boom');
      }),
    ).rejects.toThrow(/boom|SQLite/);
    const count = await manager.get('crm', `SELECT count(*) AS n FROM ${quoteIdentifier('t')}`);
    expect(Number((count as { n: number | bigint }).n)).toBe(0);

    await expect(
      manager.transaction(
        'crm',
        (tx) => {
          for (let i = 0; i < 10; i++) {
            tx.run(`INSERT INTO ${quoteIdentifier('t')} (v) VALUES (?)`, [String(i)]);
          }
        },
        { maxStatements: 3 },
      ),
    ).rejects.toMatchObject({ code: 'RESOURCE_EXHAUSTED' });
    expect(
      Number(
        (
          (await manager.get('crm', `SELECT count(*) AS n FROM ${quoteIdentifier('t')}`)) as {
            n: number | bigint;
          }
        ).n,
      ),
    ).toBe(0);

    await expect(
      manager.transaction(
        'crm',
        async (tx) => {
          tx.run(`INSERT INTO ${quoteIdentifier('t')} (v) VALUES (?)`, ['x']);
          await new Promise((r) => setTimeout(r, 50));
          tx.run(`INSERT INTO ${quoteIdentifier('t')} (v) VALUES (?)`, ['y']);
        },
        { timeoutMs: 10 },
      ),
    ).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' });
  });

  it('serializes concurrent writers so both commit without interleaving corruption', async () => {
    await manager.run(
      'crm',
      `CREATE TABLE ${quoteIdentifier('counter')} (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL) STRICT`,
    );
    await manager.run('crm', `INSERT INTO ${quoteIdentifier('counter')} (id, n) VALUES (1, 0)`);

    const bump = () =>
      manager.transaction('crm', async (tx) => {
        const row = tx.get(`SELECT n FROM ${quoteIdentifier('counter')} WHERE id = 1`) as {
          n: number | bigint;
        };
        await new Promise((r) => setTimeout(r, 5));
        tx.run(`UPDATE ${quoteIdentifier('counter')} SET n = ? WHERE id = 1`, [Number(row.n) + 1]);
      });

    await Promise.all([bump(), bump(), bump(), bump(), bump()]);
    const final = await manager.get(
      'crm',
      `SELECT n FROM ${quoteIdentifier('counter')} WHERE id = 1`,
    );
    expect(Number((final as { n: number | bigint }).n)).toBe(5);
  });

  it('maps cross-process write lock to RESOURCE_EXHAUSTED (not a hang)', async () => {
    const opened = manager.open('crm');
    await manager.run(
      'crm',
      `CREATE TABLE ${quoteIdentifier('x')} (id INTEGER PRIMARY KEY) STRICT`,
    );
    // Close manager connection so the child can take the reserved lock; then reopen with short busy timeout.
    await manager.close('crm');

    const child = spawn(
      process.execPath,
      [join(here, 'fixtures/hold-write-lock.mjs'), opened.path, '5000'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child lock timeout')), 5000);
      child.stdout?.on('data', (buf: Buffer) => {
        if (buf.toString().includes('LOCKED')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('error', reject);
    });

    const locked = new BusinessDatabaseManager({
      controlDb: control,
      databasesDir,
      clock,
      limits: { busyTimeoutMs: 200 },
    });
    const start = Date.now();
    try {
      await locked.transaction('crm', (tx) => {
        tx.run(`INSERT INTO ${quoteIdentifier('x')} (id) VALUES (1)`);
      });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(PlatformError);
      expect((e as PlatformError).code).toBe('RESOURCE_EXHAUSTED');
      expect((e as PlatformError).retryable).toBe(true);
      expect(Date.now() - start).toBeLessThan(3000);
    } finally {
      await locked.closeAll();
      child.kill('SIGTERM');
      await new Promise<void>((r) => child.on('exit', () => r()));
    }
  }, 15_000);

  it('refuses retired databases and closes cleanly', async () => {
    const { retireLogicalDatabase } = await import('../src/index.js');
    retireLogicalDatabase(control, 'notes', clock);
    expect(() => manager.open('notes')).toThrow(PlatformError);
    try {
      manager.open('notes');
    } catch (e) {
      expect((e as PlatformError).code).toBe('CONFLICT');
    }
    await manager.closeAll();
    await expect(manager.run('crm', 'SELECT 1')).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
  });
});
