import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  BusinessDatabaseManager,
  addDecimals,
  assertNotDatabaseSync,
  backupWorkspace,
  createLogicalDatabase,
  encodeDecimal,
  encodeValue,
  openControlDb,
  quoteIdentifier,
  restoreWorkspace,
  type Clock,
} from '../src/index.js';

/**
 * Phase 03 exit evidence:
 * - two physical SQLite files persist across close/reopen (restart)
 * - transaction rollback works
 * - precision tests pass
 * - backup restorable independently
 * - no method returns a raw DatabaseSync handle
 */

describe('Phase 03 exit evidence', () => {
  it('two physical DBs persist across restart; rollback; precision; backup; no raw handles', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-'));
    const platformDir = join(dir, '.platform');
    const databasesDir = join(platformDir, 'databases');
    const controlPath = join(platformDir, 'control.sqlite');
    const t = Date.parse('2026-09-01T00:00:00.000Z');
    const clock: Clock = { now: () => new Date(t) };

    try {
      mkdirSync(platformDir, { recursive: true, mode: 0o700 });
      // --- boot ---
      let control = openControlDb(controlPath).db;
      control
        .prepare(
          `INSERT INTO workspace_metadata (singleton, workspace_id, environment_id, format_version, created_at)
           VALUES (1, 'ws_phase03', 'env_local', 1, ?)`,
        )
        .run('2026-09-01T00:00:00.000Z');
      createLogicalDatabase(control, { alias: 'crm', databasesDir, clock });
      createLogicalDatabase(control, { alias: 'billing', databasesDir, clock });
      let manager = new BusinessDatabaseManager({ controlDb: control, databasesDir, clock });

      await manager.run(
        'crm',
        `CREATE TABLE ${quoteIdentifier('accounts')} (
          id TEXT PRIMARY KEY,
          balance TEXT NOT NULL
        ) STRICT`,
      );
      await manager.run(
        'billing',
        `CREATE TABLE ${quoteIdentifier('invoices')} (
          id TEXT PRIMARY KEY,
          amount TEXT NOT NULL,
          big INTEGER NOT NULL
        ) STRICT`,
      );

      await manager.transaction('crm', (tx) => {
        tx.run(`INSERT INTO ${quoteIdentifier('accounts')} (id, balance) VALUES (?, ?)`, [
          'a1',
          encodeDecimal('0.10', 10, 2),
        ]);
        tx.enqueueOutbox('account.opened', { id: 'a1' });
      });
      await manager.run(
        'billing',
        `INSERT INTO ${quoteIdentifier('invoices')} (id, amount, big) VALUES (?, ?, ?)`,
        ['i1', encodeDecimal('0.20', 10, 2), encodeValue({ type: 'bigint' }, 2n ** 60n)],
      );

      // Rollback leaves no partial writes
      await expect(
        manager.transaction('crm', (tx) => {
          tx.run(`INSERT INTO ${quoteIdentifier('accounts')} (id, balance) VALUES (?, ?)`, [
            'a2',
            '99.00',
          ]);
          throw new Error('abort');
        }),
      ).rejects.toThrow();
      const mid = await manager.get(
        'crm',
        `SELECT count(*) AS n FROM ${quoteIdentifier('accounts')}`,
      );
      expect(Number((mid as { n: number | bigint }).n)).toBe(1);

      // Precision: 0.10 + 0.20 == 0.30 exactly
      expect(addDecimals('0.10', '0.20', 10, 2)).toBe(encodeDecimal('0.30', 10, 2));

      const openInfo = manager.open('crm');
      assertNotDatabaseSync(openInfo);
      assertNotDatabaseSync(manager.listOpen());

      // --- simulate restart ---
      await manager.closeAll();
      control.close();

      control = openControlDb(controlPath).db;
      manager = new BusinessDatabaseManager({ controlDb: control, databasesDir, clock });
      const accounts = await manager.all(
        'crm',
        `SELECT id, balance FROM ${quoteIdentifier('accounts')}`,
      );
      const invoices = await manager.all(
        'billing',
        `SELECT id, amount, big FROM ${quoteIdentifier('invoices')}`,
      );
      expect(accounts).toEqual([{ id: 'a1', balance: '0.1' }]);
      expect(invoices).toHaveLength(1);
      expect(invoices[0]?.amount).toBe('0.2');
      expect(invoices[0]?.big).toBe(2n ** 60n);
      assertNotDatabaseSync(accounts);
      assertNotDatabaseSync(invoices[0]);

      // --- backup + independent restore ---
      const backupDir = join(dir, 'backup');
      await backupWorkspace({
        controlDb: control,
        controlDbPath: controlPath,
        manager,
        destDir: backupDir,
        clock,
      });
      await manager.closeAll();
      control.close();

      const restored = join(dir, 'restored');
      const report = restoreWorkspace(backupDir, restored);
      expect(report.sourceWorkspaceId).toBe('ws_phase03');

      const restoredControl = openControlDb(join(restored, '.platform', 'control.sqlite'));
      const restoredMgr = new BusinessDatabaseManager({
        controlDb: restoredControl.db,
        databasesDir: join(restored, '.platform', 'databases'),
        clock,
      });
      const restoredAccounts = await restoredMgr.all(
        'crm',
        `SELECT balance FROM ${quoteIdentifier('accounts')}`,
      );
      const restoredInvoices = await restoredMgr.all(
        'billing',
        `SELECT amount FROM ${quoteIdentifier('invoices')}`,
      );
      expect(restoredAccounts).toEqual([{ balance: '0.1' }]);
      expect(restoredInvoices).toEqual([{ amount: '0.2' }]);
      assertNotDatabaseSync(restoredAccounts);

      // Type-level: public manager methods do not advertise DatabaseSync returns.
      type PublicReturns =
        | ReturnType<BusinessDatabaseManager['open']>
        | Awaited<ReturnType<BusinessDatabaseManager['run']>>
        | Awaited<ReturnType<BusinessDatabaseManager['all']>>
        | Awaited<ReturnType<BusinessDatabaseManager['get']>>;
      type ContainsDbSync = PublicReturns extends DatabaseSync
        ? true
        : DatabaseSync extends PublicReturns
          ? true
          : false;
      const noRawHandle: ContainsDbSync = false;
      expect(noRawHandle).toBe(false);

      await restoredMgr.closeAll();
      restoredControl.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
