import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BusinessDatabaseManager,
  createLogicalDatabase,
  openControlDb,
  quoteIdentifier,
  type Clock,
} from '../src/index.js';

let dir: string;
let control: DatabaseSync;
let databasesDir: string;
let manager: BusinessDatabaseManager;
let t: number;
const clock: Clock = { now: () => new Date(t) };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obx-'));
  databasesDir = join(dir, '.platform', 'databases');
  control = openControlDb(join(dir, 'control.sqlite')).db;
  t = Date.parse('2026-07-01T00:00:00.000Z');
  control
    .prepare(
      `INSERT INTO workspace_metadata (singleton, workspace_id, environment_id, format_version, created_at)
       VALUES (1, 'ws_obx', 'env_local', 1, ?)`,
    )
    .run('2026-07-01T00:00:00.000Z');
  createLogicalDatabase(control, { alias: 'crm', databasesDir, clock });
  manager = new BusinessDatabaseManager({ controlDb: control, databasesDir, clock });
});

afterEach(async () => {
  await manager.closeAll();
  control.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('outbox primitive', () => {
  it('creates _platform_meta and _platform_outbox on open', async () => {
    manager.open('crm');
    const tables = await manager.all(
      'crm',
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '_platform_%' ORDER BY name`,
    );
    expect(tables.map((r) => r.name)).toEqual(['_platform_meta', '_platform_outbox']);
    const ver = await manager.get(
      'crm',
      `SELECT value FROM _platform_meta WHERE key = 'format_version'`,
    );
    expect(ver).toEqual({ value: '1' });
  });

  it('enqueueOutbox is atomic with business writes (rollback removes it)', async () => {
    await manager.run(
      'crm',
      `CREATE TABLE ${quoteIdentifier('orders')} (id TEXT PRIMARY KEY, total TEXT NOT NULL) STRICT`,
    );

    await expect(
      manager.transaction('crm', (tx) => {
        tx.run(`INSERT INTO ${quoteIdentifier('orders')} (id, total) VALUES (?, ?)`, [
          'o1',
          '10.00',
        ]);
        tx.enqueueOutbox('order.created', { id: 'o1' });
        throw new PlatformErrorLike();
      }),
    ).rejects.toThrow();

    const orders = await manager.get(
      'crm',
      `SELECT count(*) AS n FROM ${quoteIdentifier('orders')}`,
    );
    const outbox = await manager.get('crm', `SELECT count(*) AS n FROM _platform_outbox`);
    expect(Number((orders as { n: number | bigint }).n)).toBe(0);
    expect(Number((outbox as { n: number | bigint }).n)).toBe(0);

    await manager.transaction('crm', (tx) => {
      tx.run(`INSERT INTO ${quoteIdentifier('orders')} (id, total) VALUES (?, ?)`, ['o2', '5.00']);
      const evt = tx.enqueueOutbox('order.created', { id: 'o2', total: '5.00' });
      expect(evt.seq).toBeGreaterThan(0);
      expect(evt.id).toMatch(/^evt_/);
    });

    const pending = await manager.claimOutbox('crm', 10);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.eventType).toBe('order.created');
    expect(JSON.parse(pending[0]!.payloadJson)).toEqual({ id: 'o2', total: '5.00' });

    const marked = await manager.markDispatched('crm', [pending[0]!.id]);
    expect(marked).toBe(1);
    expect(await manager.claimOutbox('crm', 10)).toHaveLength(0);
  });

  it('documents same-database only: ATTACH rejected at SQL entry points', async () => {
    await expect(
      manager.run('crm', `ATTACH DATABASE '${join(dir, 'x.sqlite')}' AS other`),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      manager.transaction('crm', (tx) => {
        tx.run(`ATTACH DATABASE '${join(dir, 'x.sqlite')}' AS other`);
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });
});

class PlatformErrorLike extends Error {
  constructor() {
    super('force rollback');
  }
}
