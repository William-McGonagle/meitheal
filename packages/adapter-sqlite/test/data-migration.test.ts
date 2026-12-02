import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import { canonicalizeSchema, defineSchema, table, t, type SchemaIR } from '@meitheal/schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BusinessDatabaseManager } from '../src/business-db.js';
import { openControlDb } from '../src/control.js';
import {
  MIGRATION_STEPS,
  getMigrationRun,
  planMigration,
  recoverMigrations,
  restoreBackupToNewDirectory,
  retireGeneration,
  rollbackMigration,
  runMigration,
  runMigrationSet,
  type MigrationStepName,
} from '../src/data-migration.js';
import { createLogicalDatabase } from '../src/databases.js';
import type { Clock } from '../src/identity.js';
import { quoteIdentifier } from '../src/sql-guard.js';
import { deploySchema, getActiveDeployment, publishSchemaVersion } from '../src/schema-registry.js';

function customersV1(): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version: '1.0.0',
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique(),
            name: t.text({ id: 'fld_name' }),
            active: t.boolean({ id: 'fld_active' }),
          },
        }),
      },
    }),
  );
}

function customersV2Additive(): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version: '1.1.0',
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique(),
            name: t.text({ id: 'fld_name' }),
            active: t.boolean({ id: 'fld_active' }),
            note: t.text({ id: 'fld_note' }).nullable(),
          },
        }),
      },
    }),
  );
}

function customersV2Rename(): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version: '1.2.0',
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique(),
            companyName: t.text({ id: 'fld_name' }),
            active: t.boolean({ id: 'fld_active' }),
          },
        }),
      },
    }),
  );
}

function customersV2Default(): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version: '1.3.0',
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique(),
            name: t.text({ id: 'fld_name' }),
            active: t.boolean({ id: 'fld_active' }),
            region: t.text({ id: 'fld_region' }).default('us'),
          },
        }),
      },
    }),
  );
}

function customersV2Status(): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version: '2.0.0',
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique(),
            name: t.text({ id: 'fld_name' }),
            status: t.enum({ id: 'fld_status', values: ['active', 'inactive'] }),
          },
        }),
      },
    }),
  );
}

function customersUniqueEmail(version: string): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version,
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique(),
            name: t.text({ id: 'fld_name' }),
            active: t.boolean({ id: 'fld_active' }),
            email: t.text({ id: 'fld_email' }),
          },
          indexes: [{ id: 'idx_email', fields: ['fld_email'], unique: true }],
        }),
      },
    }),
  );
}

function customersWithEmailNoUnique(): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version: '1.0.0',
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique(),
            name: t.text({ id: 'fld_name' }),
            active: t.boolean({ id: 'fld_active' }),
            email: t.text({ id: 'fld_email' }),
          },
        }),
      },
    }),
  );
}

function orgCustomerFk(version: string, withFk: boolean): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version,
      tables: {
        orgs: table('orgs', {
          id: 'tbl_org',
          primaryKey: ['fld_org_id'],
          fields: {
            id: t.uuid({ id: 'fld_org_id' }).unique(),
            name: t.text({ id: 'fld_org_name' }),
          },
        }),
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique(),
            name: t.text({ id: 'fld_name' }),
            orgId: withFk
              ? t.uuid({ id: 'fld_org_id_ref' }).references({
                  kind: 'same-db',
                  tableId: 'tbl_org',
                  onDelete: 'restrict',
                })
              : t.uuid({ id: 'fld_org_id_ref' }),
          },
        }),
      },
    }),
  );
}

function richTypesV1(): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.rich',
      version: '1.0.0',
      tables: {
        items: table('items', {
          id: 'tbl_item',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique(),
            label: t.text({ id: 'fld_label' }).nullable(),
            big: t.bigint({ id: 'fld_big' }),
            amount: t.decimal({ id: 'fld_amount', precision: 20, scale: 4 }),
            flag: t.boolean({ id: 'fld_flag' }).nullable(),
            when: t.timestamp({ id: 'fld_when' }).nullable(),
          },
        }),
      },
    }),
  );
}

function richTypesV2(): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.rich',
      version: '1.1.0',
      tables: {
        items: table('items', {
          id: 'tbl_item',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique(),
            label: t.text({ id: 'fld_label' }).nullable(),
            big: t.bigint({ id: 'fld_big' }),
            amount: t.decimal({ id: 'fld_amount', precision: 20, scale: 4 }),
            flag: t.boolean({ id: 'fld_flag' }).nullable(),
            when: t.timestamp({ id: 'fld_when' }).nullable(),
            extra: t.text({ id: 'fld_extra' }).nullable(),
          },
        }),
      },
    }),
  );
}

function pkChangeV2(): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version: '2.1.0',
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id', 'fld_name'],
          fields: {
            id: t.uuid({ id: 'fld_id' }),
            name: t.text({ id: 'fld_name' }),
            active: t.boolean({ id: 'fld_active' }),
          },
        }),
      },
    }),
  );
}

let dir: string;
let controlDb: DatabaseSync;
let databasesDir: string;
let manager: BusinessDatabaseManager;
let nowMs: number;
const clock: Clock = { now: () => new Date(nowMs) };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mig-'));
  databasesDir = join(dir, '.platform', 'databases');
  controlDb = openControlDb(join(dir, 'control.sqlite')).db;
  nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  controlDb
    .prepare(
      `INSERT INTO workspace_metadata (singleton, workspace_id, environment_id, format_version, created_at)
       VALUES (1, 'ws_mig', 'env_local', 1, ?)`,
    )
    .run('2026-06-01T12:00:00.000Z');
  manager = new BusinessDatabaseManager({ controlDb, databasesDir, clock });
});

afterEach(async () => {
  await manager.closeAll();
  controlDb.close();
  rmSync(dir, { recursive: true, force: true });
});

async function seedCustomers(
  ir: SchemaIR = customersV1(),
  rows: Array<{ id: string; name: string; active: number }> = [
    { id: '11111111-1111-4111-8111-111111111111', name: "O'Brien", active: 1 },
    { id: '22222222-2222-4222-8222-222222222222', name: '日本語', active: 0 },
  ],
): Promise<void> {
  createLogicalDatabase(controlDb, { alias: 'crm', databasesDir, clock });
  await publishSchemaVersion(controlDb, ir, { createdBy: 'u', clock });
  await deploySchema(manager, controlDb, {
    databaseAlias: 'crm',
    schemaId: ir.id,
    version: ir.version,
    clock,
  });
  for (const r of rows) {
    await manager.run(
      'crm',
      `INSERT INTO ${quoteIdentifier('tbl_customer_g1')}
        (${quoteIdentifier('fld_id')}, ${quoteIdentifier('fld_name')}, ${quoteIdentifier('fld_active')}, ${quoteIdentifier('_platform_rev')})
       VALUES (?, ?, ?, 1)`,
      [r.id, r.name, r.active],
    );
  }
}

describe('planMigration', () => {
  it('builds additive plan with null for new nullable column', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    const plan = await planMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
    });
    expect(plan.sourceGeneration).toBe(1);
    expect(plan.targetGeneration).toBe(2);
    expect(plan.tables[0]!.estimatedRows).toBe(2);
    expect(plan.tables[0]!.columns.find((c) => c.targetFieldId === 'fld_note')?.kind).toBe('null');
    expect(plan.lockImpact.strategy).toBe('hold-write-mutex-for-copy');
    expect(plan.lockImpact.concurrentWriteBehavior).toBe('wait-on-mutex');
    expect(plan.lockImpact.stepsHoldingWriteMutex).toEqual(['backfill', 'validate', 'activate']);
  });

  it('rename-by-stable-id copies without explicit mapping', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Rename(), { createdBy: 'u', clock });
    const plan = await planMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.2.0',
    });
    expect(plan.tables[0]!.columns.find((c) => c.targetFieldId === 'fld_name')?.kind).toBe('copy');
  });

  it('uses literal default for new required field', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Default(), { createdBy: 'u', clock });
    const plan = await planMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.3.0',
    });
    const region = plan.tables[0]!.columns.find((c) => c.targetFieldId === 'fld_region');
    expect(region).toMatchObject({ kind: 'constant', constant: 'us' });
  });

  it('requires explicit mapping for bool→enum', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Status(), { createdBy: 'u', clock });
    await expect(
      planMigration({
        control: controlDb,
        databases: manager,
        database: 'crm',
        schemaId: 'crm.customers',
        toVersion: '2.0.0',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const plan = await planMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '2.0.0',
      mappings: [
        {
          tableId: 'tbl_customer',
          columns: [
            {
              targetFieldId: 'fld_status',
              from: {
                map: 'fld_active',
                cases: [
                  { from: true, to: 'active' },
                  { from: false, to: 'inactive' },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(plan.tables[0]!.columns.find((c) => c.targetFieldId === 'fld_status')?.kind).toBe('map');
  });
});

describe('dry run', () => {
  it('has no side effects: no journal, no backup files, no new generation', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    const beforeTables = await manager.all(
      'crm',
      `SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'tbl_customer%'`,
    );
    const { plan, report } = await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      dryRun: true,
      clock,
    });
    expect(report).toBeNull();
    expect(plan.targetGeneration).toBe(2);
    const journal = controlDb.prepare(`SELECT count(*) AS n FROM migration_runs`).get() as {
      n: number;
    };
    expect(Number(journal.n)).toBe(0);
    const afterTables = await manager.all(
      'crm',
      `SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'tbl_customer%'`,
    );
    expect(afterTables).toEqual(beforeTables);
    expect(getActiveDeployment(controlDb, 'crm', 'crm.customers')?.physicalGeneration).toBe(1);
    const backupRoot = join(dir, '.platform', 'migration-backups');
    expect(existsSync(backupRoot) ? readdirSync(backupRoot) : []).toEqual([]);
  });
});

describe('runMigration happy paths', () => {
  it('additive migration copies rows and activates new generation', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    const { report } = await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      clock,
      batchSize: 1,
    });
    expect(report?.status).toBe('completed');
    expect(report?.lockHeldMs).toBeTypeOf('number');
    expect(getActiveDeployment(controlDb, 'crm', 'crm.customers')).toMatchObject({
      version: '1.1.0',
      physicalGeneration: 2,
      status: 'active',
    });
    const rows = await manager.all(
      'crm',
      `SELECT ${quoteIdentifier('fld_id')}, ${quoteIdentifier('fld_note')} FROM ${quoteIdentifier('tbl_customer_g2')} ORDER BY 1`,
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r['fld_note'] === null)).toBe(true);
    // Old generation still present by default
    const old = await manager.all(
      'crm',
      `SELECT count(*) AS n FROM ${quoteIdentifier('tbl_customer_g1')}`,
    );
    expect(Number(old[0]!['n'])).toBe(2);
  });

  it('applies bool→enum mapping and preserves unicode/quotes', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Status(), { createdBy: 'u', clock });
    const { report } = await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '2.0.0',
      clock,
      mappings: [
        {
          tableId: 'tbl_customer',
          columns: [
            {
              targetFieldId: 'fld_status',
              from: {
                map: 'fld_active',
                cases: [
                  { from: true, to: 'active' },
                  { from: false, to: 'inactive' },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(report?.status).toBe('completed');
    const rows = await manager.all(
      'crm',
      `SELECT ${quoteIdentifier('fld_name')}, ${quoteIdentifier('fld_status')}
       FROM ${quoteIdentifier('tbl_customer_g2')} ORDER BY ${quoteIdentifier('fld_name')}`,
    );
    expect(rows).toEqual([
      { fld_name: "O'Brien", fld_status: 'active' },
      { fld_name: '日本語', fld_status: 'inactive' },
    ]);
  });

  it('fills defaulted columns', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Default(), { createdBy: 'u', clock });
    await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.3.0',
      clock,
    });
    const rows = await manager.all(
      'crm',
      `SELECT DISTINCT ${quoteIdentifier('fld_region')} AS r FROM ${quoteIdentifier('tbl_customer_g2')}`,
    );
    expect(rows).toEqual([{ r: 'us' }]);
  });

  it('idempotent re-run of completed migration returns existing report', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    const first = await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      clock,
    });
    const second = await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      clock,
    });
    expect(second.report?.runId).toBe(first.report?.runId);
    expect(second.report?.status).toBe('completed');
    const count = controlDb.prepare(`SELECT count(*) AS n FROM migration_runs`).get() as {
      n: number;
    };
    expect(Number(count.n)).toBe(1);
  });
});

describe('failure injection + recovery', () => {
  const steps: MigrationStepName[] = [...MIGRATION_STEPS];

  for (const step of steps) {
    it(`recovers after failBeforeStep:${step}`, async () => {
      await seedCustomers();
      await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
      await expect(
        runMigration({
          control: controlDb,
          databases: manager,
          database: 'crm',
          schemaId: 'crm.customers',
          toVersion: '1.1.0',
          clock,
          contract: step === 'contract',
          testHooks: { failBeforeStep: step },
        }),
      ).rejects.toBeInstanceOf(PlatformError);

      const activeBefore = getActiveDeployment(controlDb, 'crm', 'crm.customers');
      // failBefore contract means activate already finished
      if (step === 'contract') {
        expect(activeBefore?.physicalGeneration).toBe(2);
      } else {
        expect(activeBefore?.physicalGeneration).toBe(1);
      }

      const recovered = await recoverMigrations({
        control: controlDb,
        databases: manager,
        clock,
      });
      expect(recovered.some((r) => r.status === 'completed')).toBe(true);
      const active = getActiveDeployment(controlDb, 'crm', 'crm.customers');
      expect(active?.physicalGeneration).toBe(2);
      expect(active?.version).toBe('1.1.0');
      // Not mixed: only one active
      const actives = controlDb
        .prepare(
          `SELECT count(*) AS n FROM schema_deployments WHERE status = 'active' AND schema_id = ?`,
        )
        .get('crm.customers') as { n: number };
      expect(Number(actives.n)).toBe(1);
    });
  }

  for (const step of ['backup', 'expand', 'backfill', 'validate', 'activate'] as const) {
    it(`recovers after failAfterStep:${step}`, async () => {
      await seedCustomers();
      await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
      await expect(
        runMigration({
          control: controlDb,
          databases: manager,
          database: 'crm',
          schemaId: 'crm.customers',
          toVersion: '1.1.0',
          clock,
          testHooks: { failAfterStep: step },
        }),
      ).rejects.toBeInstanceOf(PlatformError);

      await recoverMigrations({ control: controlDb, databases: manager, clock });
      const active = getActiveDeployment(controlDb, 'crm', 'crm.customers');
      // After activate work completes, binding may already be new; recovery finishes journal.
      expect(active?.version === '1.1.0' || active?.version === '1.0.0').toBe(true);
      if (step === 'activate') {
        expect(active?.version).toBe('1.1.0');
      }
      const final = await recoverMigrations({ control: controlDb, databases: manager, clock });
      void final;
      const done = getActiveDeployment(controlDb, 'crm', 'crm.customers');
      expect(done?.version).toBe('1.1.0');
      expect(done?.physicalGeneration).toBe(2);
    });
  }
});

describe('drift detection', () => {
  it('blocks when source fingerprint no longer matches live tables', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    // Corrupt physical table
    await manager.run(
      'crm',
      `ALTER TABLE ${quoteIdentifier('tbl_customer_g1')} ADD COLUMN junk TEXT`,
    );
    await expect(
      runMigration({
        control: controlDb,
        databases: manager,
        database: 'crm',
        schemaId: 'crm.customers',
        toVersion: '1.1.0',
        clock,
      }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/CONFLICT|VALIDATION_FAILED/) });
  });
});

describe('unique constraint / rebuild', () => {
  it('fails before activation when unique index would reject duplicates', async () => {
    createLogicalDatabase(controlDb, { alias: 'crm', databasesDir, clock });
    await publishSchemaVersion(controlDb, customersWithEmailNoUnique(), {
      createdBy: 'u',
      clock,
    });
    await deploySchema(manager, controlDb, {
      databaseAlias: 'crm',
      schemaId: 'crm.customers',
      version: '1.0.0',
      clock,
    });
    await manager.run(
      'crm',
      `INSERT INTO ${quoteIdentifier('tbl_customer_g1')}
        (${quoteIdentifier('fld_id')}, ${quoteIdentifier('fld_name')}, ${quoteIdentifier('fld_active')}, ${quoteIdentifier('fld_email')}, ${quoteIdentifier('_platform_rev')})
       VALUES (?, ?, 1, ?, 1)`,
      ['11111111-1111-4111-8111-111111111111', 'a', 'dup@ex.com'],
    );
    await manager.run(
      'crm',
      `INSERT INTO ${quoteIdentifier('tbl_customer_g1')}
        (${quoteIdentifier('fld_id')}, ${quoteIdentifier('fld_name')}, ${quoteIdentifier('fld_active')}, ${quoteIdentifier('fld_email')}, ${quoteIdentifier('_platform_rev')})
       VALUES (?, ?, 1, ?, 1)`,
      ['22222222-2222-4222-8222-222222222222', 'b', 'dup@ex.com'],
    );
    await publishSchemaVersion(controlDb, customersUniqueEmail('2.0.0'), {
      createdBy: 'u',
      clock,
    });
    await expect(
      runMigration({
        control: controlDb,
        databases: manager,
        database: 'crm',
        schemaId: 'crm.customers',
        toVersion: '2.0.0',
        clock,
      }),
    ).rejects.toBeInstanceOf(PlatformError);
    expect(getActiveDeployment(controlDb, 'crm', 'crm.customers')?.version).toBe('1.0.0');
    expect(getActiveDeployment(controlDb, 'crm', 'crm.customers')?.physicalGeneration).toBe(1);
  });

  it('preserves FK relationships across generations', async () => {
    createLogicalDatabase(controlDb, { alias: 'crm', databasesDir, clock });
    const v1 = orgCustomerFk('1.0.0', true);
    await publishSchemaVersion(controlDb, v1, { createdBy: 'u', clock });
    await deploySchema(manager, controlDb, {
      databaseAlias: 'crm',
      schemaId: 'crm.customers',
      version: '1.0.0',
      clock,
    });
    const orgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const custId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await manager.run(
      'crm',
      `INSERT INTO ${quoteIdentifier('tbl_org_g1')} (${quoteIdentifier('fld_org_id')}, ${quoteIdentifier('fld_org_name')}, ${quoteIdentifier('_platform_rev')}) VALUES (?, ?, 1)`,
      [orgId, 'Acme'],
    );
    await manager.run(
      'crm',
      `INSERT INTO ${quoteIdentifier('tbl_customer_g1')} (${quoteIdentifier('fld_id')}, ${quoteIdentifier('fld_name')}, ${quoteIdentifier('fld_org_id_ref')}, ${quoteIdentifier('_platform_rev')}) VALUES (?, ?, ?, 1)`,
      [custId, 'c', orgId],
    );
    const v2 = orgCustomerFk('1.1.0', true);
    // Add nullable field to force new version
    const v2plus = canonicalizeSchema(
      defineSchema({
        id: 'crm.customers',
        version: '1.1.0',
        tables: {
          orgs: table('orgs', {
            id: 'tbl_org',
            primaryKey: ['fld_org_id'],
            fields: {
              id: t.uuid({ id: 'fld_org_id' }).unique(),
              name: t.text({ id: 'fld_org_name' }),
              tag: t.text({ id: 'fld_org_tag' }).nullable(),
            },
          }),
          customers: table('customers', {
            id: 'tbl_customer',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }).unique(),
              name: t.text({ id: 'fld_name' }),
              orgId: t.uuid({ id: 'fld_org_id_ref' }).references({
                kind: 'same-db',
                tableId: 'tbl_org',
                onDelete: 'restrict',
              }),
            },
          }),
        },
      }),
    );
    void v2;
    await publishSchemaVersion(controlDb, v2plus, { createdBy: 'u', clock });
    await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      clock,
    });
    const row = await manager.get(
      'crm',
      `SELECT ${quoteIdentifier('fld_org_id_ref')} AS o FROM ${quoteIdentifier('tbl_customer_g2')} WHERE ${quoteIdentifier('fld_id')} = ?`,
      [custId],
    );
    expect(row?.['o']).toBe(orgId);
  });

  it('supports composite PK change rebuild', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, pkChangeV2(), { createdBy: 'u', clock });
    await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '2.1.0',
      clock,
    });
    const rows = await manager.all(
      'crm',
      `SELECT count(*) AS n FROM ${quoteIdentifier('tbl_customer_g2')}`,
    );
    expect(Number(rows[0]!['n'])).toBe(2);
    expect(getActiveDeployment(controlDb, 'crm', 'crm.customers')?.version).toBe('2.1.0');
  });
});

describe('large batch + exact types', () => {
  it('copies 5k rows across batches preserving bigint beyond 2^53, decimals, nulls, timestamps', async () => {
    createLogicalDatabase(controlDb, { alias: 'crm', databasesDir, clock });
    await publishSchemaVersion(controlDb, richTypesV1(), { createdBy: 'u', clock });
    await deploySchema(manager, controlDb, {
      databaseAlias: 'crm',
      schemaId: 'crm.rich',
      version: '1.0.0',
      clock,
    });
    const big = 9007199254740993n; // > Number.MAX_SAFE_INTEGER
    await manager.transaction(
      'crm',
      (tx) => {
        for (let i = 0; i < 5000; i++) {
          const id = `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
          tx.run(
            `INSERT INTO ${quoteIdentifier('tbl_item_g1')} (
              ${quoteIdentifier('fld_id')}, ${quoteIdentifier('fld_label')}, ${quoteIdentifier('fld_big')},
              ${quoteIdentifier('fld_amount')}, ${quoteIdentifier('fld_flag')}, ${quoteIdentifier('fld_when')},
              ${quoteIdentifier('_platform_rev')}
            ) VALUES (?, ?, ?, ?, ?, ?, 3)`,
            [
              id,
              i % 7 === 0 ? null : `row-${i}-"quote"`,
              big + BigInt(i),
              `${i}.1234`,
              i % 3 === 0 ? null : i % 2,
              i % 5 === 0 ? null : '2026-01-02T03:04:05.678Z',
            ],
          );
        }
      },
      { maxStatements: 6000, timeoutMs: 60_000 },
    );
    await publishSchemaVersion(controlDb, richTypesV2(), { createdBy: 'u', clock });
    const { report } = await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.rich',
      toVersion: '1.1.0',
      clock,
      batchSize: 200,
    });
    expect(report?.status).toBe('completed');
    const count = await manager.get(
      'crm',
      `SELECT count(*) AS n FROM ${quoteIdentifier('tbl_item_g2')}`,
    );
    expect(Number(count?.['n'])).toBe(5000);
    const sample = await manager.get(
      'crm',
      `SELECT ${quoteIdentifier('fld_big')} AS b, ${quoteIdentifier('fld_amount')} AS a,
              ${quoteIdentifier('fld_flag')} AS f, ${quoteIdentifier('_platform_rev')} AS r
       FROM ${quoteIdentifier('tbl_item_g2')}
       WHERE ${quoteIdentifier('fld_id')} = ?`,
      ['00000000-0000-4000-8000-000000000000'],
    );
    expect(sample?.['b']).toBe(big);
    expect(sample?.['a']).toBe('0.1234');
    expect(sample?.['f']).toBeNull();
    expect(Number(sample?.['r'])).toBe(3);
  }, 120_000);
});

describe('rollback', () => {
  it('rolls back to prior generation when still present', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    const { report } = await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      clock,
    });
    const rolled = await rollbackMigration({
      control: controlDb,
      databases: manager,
      runId: report!.runId,
      clock,
    });
    expect(rolled.status).toBe('rolled_back');
    expect(getActiveDeployment(controlDb, 'crm', 'crm.customers')?.physicalGeneration).toBe(1);
    // Forensic tables kept
    const g2 = await manager.all(
      'crm',
      `SELECT name FROM sqlite_master WHERE type='table' AND name = 'tbl_customer_g2'`,
    );
    expect(g2).toHaveLength(1);
  });

  it('refuses rollback after post-activate writes unless acknowledgeDataLoss', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    const { report } = await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      clock,
    });
    await manager.run(
      'crm',
      `UPDATE ${quoteIdentifier('tbl_customer_g2')} SET ${quoteIdentifier('fld_note')} = 'x'`,
    );
    await expect(
      rollbackMigration({
        control: controlDb,
        databases: manager,
        runId: report!.runId,
        clock,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const rolled = await rollbackMigration({
      control: controlDb,
      databases: manager,
      runId: report!.runId,
      acknowledgeDataLoss: true,
      clock,
    });
    expect(rolled.status).toBe('rolled_back');
    expect(getActiveDeployment(controlDb, 'crm', 'crm.customers')?.physicalGeneration).toBe(1);
  });
});

describe('restoreBackupToNewDirectory', () => {
  it('restores into a new directory and never overwrites live db', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    const { report } = await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      clock,
    });
    const livePath = manager.resolvePath('crm');
    const liveBefore = existsSync(livePath);
    expect(liveBefore).toBe(true);

    expect(() =>
      restoreBackupToNewDirectory({
        control: controlDb,
        databasesDir,
        runId: report!.runId,
        targetDirName: 'restored_mig',
        confirm: false,
      }),
    ).toThrow(PlatformError);

    const result = restoreBackupToNewDirectory({
      control: controlDb,
      databasesDir,
      runId: report!.runId,
      targetDirName: 'restored_mig',
      confirm: true,
    });
    expect(existsSync(result.restoredPath)).toBe(true);
    expect(result.restoredPath.startsWith(join(databasesDir, 'restored_mig'))).toBe(true);
    expect(result.restoredPath).not.toBe(livePath);
    // Live file untouched (still exists; restore did not replace it)
    expect(existsSync(livePath)).toBe(true);

    // Refuse non-empty target
    writeFileSync(join(databasesDir, 'restored_mig', 'extra.txt'), 'x');
    expect(() =>
      restoreBackupToNewDirectory({
        control: controlDb,
        databasesDir,
        runId: report!.runId,
        targetDirName: 'restored_mig',
        confirm: true,
      }),
    ).toThrow(PlatformError);
  });
});

describe('retireGeneration', () => {
  it('refuses active generation and pending outbox; allows after clear', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      clock,
    });

    await expect(
      retireGeneration({
        control: controlDb,
        databases: manager,
        database: 'crm',
        schemaId: 'crm.customers',
        generation: 2,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await manager.run(
      'crm',
      `INSERT INTO _platform_outbox (id, event_type, payload_json, created_at)
       VALUES ('evt_1', 'x', '{}', '2026-06-01T12:00:00.000Z')`,
    );
    await expect(
      retireGeneration({
        control: controlDb,
        databases: manager,
        database: 'crm',
        schemaId: 'crm.customers',
        generation: 1,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await manager.run(
      'crm',
      `UPDATE _platform_outbox SET dispatched_at = '2026-06-01T12:00:01.000Z' WHERE id = 'evt_1'`,
    );

    await expect(
      retireGeneration({
        control: controlDb,
        databases: manager,
        database: 'crm',
        schemaId: 'crm.customers',
        generation: 1,
        isGenerationPinned: () => true,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const retired = await retireGeneration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      generation: 1,
      isGenerationPinned: () => false,
    });
    expect(retired.retired).toBe(true);
    const old = await manager.all(
      'crm',
      `SELECT name FROM sqlite_master WHERE type='table' AND name = 'tbl_customer_g1'`,
    );
    expect(old).toHaveLength(0);
  });
});

describe('runMigrationSet', () => {
  it('runs sequentially and reports partial failure honestly', async () => {
    createLogicalDatabase(controlDb, { alias: 'crm', databasesDir, clock });
    createLogicalDatabase(controlDb, { alias: 'hr', databasesDir, clock });
    await publishSchemaVersion(controlDb, customersV1(), { createdBy: 'u', clock });
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    await deploySchema(manager, controlDb, {
      databaseAlias: 'crm',
      schemaId: 'crm.customers',
      version: '1.0.0',
      clock,
    });
    await deploySchema(manager, controlDb, {
      databaseAlias: 'hr',
      schemaId: 'crm.customers',
      version: '1.0.0',
      clock,
    });

    const set = await runMigrationSet({
      control: controlDb,
      databases: manager,
      clock,
      members: [
        { database: 'crm', schemaId: 'crm.customers', toVersion: '1.1.0' },
        { database: 'hr', schemaId: 'crm.customers', toVersion: '9.9.9' },
      ],
    });
    expect(set.status).toBe('failed');
    expect(set.members[0]?.status).toBe('completed');
    expect(set.members[1]?.status).toBe('failed');
    expect(set.members[1]?.recoveryHint).toMatch(/recover/i);
    expect(getActiveDeployment(controlDb, 'crm', 'crm.customers')?.version).toBe('1.1.0');
    expect(getActiveDeployment(controlDb, 'hr', 'crm.customers')?.version).toBe('1.0.0');
  });
});

describe('contract option', () => {
  it('retires old generation tables when contract:true', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      contract: true,
      clock,
    });
    const old = await manager.all(
      'crm',
      `SELECT name FROM sqlite_master WHERE type='table' AND name = 'tbl_customer_g1'`,
    );
    expect(old).toHaveLength(0);
  });
});

describe('getMigrationRun', () => {
  it('loads journal report', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    const { report } = await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      clock,
    });
    const loaded = getMigrationRun(controlDb, report!.runId);
    expect(loaded?.completedSteps).toContain('activate');
    expect(loaded?.plan.lockImpact.estimatedTotalRows).toBe(2);
  });
});

describe('planning edge cases', () => {
  it('rejects unknown mapping table ids', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    await expect(
      planMigration({
        control: controlDb,
        databases: manager,
        database: 'crm',
        schemaId: 'crm.customers',
        toVersion: '1.1.0',
        mappings: [{ tableId: 'tbl_nope', columns: [] }],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('rejects unknown mapping field ids', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    await expect(
      planMigration({
        control: controlDb,
        databases: manager,
        database: 'crm',
        schemaId: 'crm.customers',
        toVersion: '1.1.0',
        mappings: [
          {
            tableId: 'tbl_customer',
            columns: [{ targetFieldId: 'fld_missing', from: { constant: 'x' } }],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('rejects SQL-like identifiers in mappings via quote guard', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Status(), { createdBy: 'u', clock });
    await expect(
      planMigration({
        control: controlDb,
        databases: manager,
        database: 'crm',
        schemaId: 'crm.customers',
        toVersion: '2.0.0',
        mappings: [
          {
            tableId: 'tbl_customer',
            columns: [
              {
                targetFieldId: 'fld_status',
                from: { map: 'fld_active; DROP TABLE x', cases: [{ from: true, to: 'active' }] },
              },
            ],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('accepts constant mapping for new required field', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Status(), { createdBy: 'u', clock });
    const plan = await planMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '2.0.0',
      mappings: [
        {
          tableId: 'tbl_customer',
          columns: [{ targetFieldId: 'fld_status', from: { constant: 'inactive' } }],
        },
      ],
    });
    expect(plan.tables[0]!.columns.find((c) => c.targetFieldId === 'fld_status')?.kind).toBe(
      'constant',
    );
  });

  it('reports medium duration class for larger estimates', async () => {
    createLogicalDatabase(controlDb, { alias: 'crm', databasesDir, clock });
    await publishSchemaVersion(controlDb, customersV1(), { createdBy: 'u', clock });
    await deploySchema(manager, controlDb, {
      databaseAlias: 'crm',
      schemaId: 'crm.customers',
      version: '1.0.0',
      clock,
    });
    await manager.transaction(
      'crm',
      (tx) => {
        for (let i = 0; i < 1500; i++) {
          const id = `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
          tx.run(
            `INSERT INTO ${quoteIdentifier('tbl_customer_g1')}
              (${quoteIdentifier('fld_id')}, ${quoteIdentifier('fld_name')}, ${quoteIdentifier('fld_active')}, ${quoteIdentifier('_platform_rev')})
             VALUES (?, ?, 1, 1)`,
            [id, `n${i}`],
          );
        }
      },
      { maxStatements: 2000, timeoutMs: 30_000 },
    );
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    const plan = await planMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
    });
    expect(plan.lockImpact.estimatedDurationClass).toBe('medium');
    expect(plan.lockImpact.estimatedTotalRows).toBe(1500);
  });
});

describe('rollback edge cases', () => {
  it('refuses rollback when prior generation tables were contracted away', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    const { report } = await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      contract: true,
      clock,
    });
    await expect(
      rollbackMigration({
        control: controlDb,
        databases: manager,
        runId: report!.runId,
        clock,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('is idempotent when already rolled back', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    const { report } = await runMigration({
      control: controlDb,
      databases: manager,
      database: 'crm',
      schemaId: 'crm.customers',
      toVersion: '1.1.0',
      clock,
    });
    await rollbackMigration({
      control: controlDb,
      databases: manager,
      runId: report!.runId,
      clock,
    });
    const again = await rollbackMigration({
      control: controlDb,
      databases: manager,
      runId: report!.runId,
      clock,
    });
    expect(again.status).toBe('rolled_back');
  });

  it('refuses rollback of non-completed runs', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    await expect(
      runMigration({
        control: controlDb,
        databases: manager,
        database: 'crm',
        schemaId: 'crm.customers',
        toVersion: '1.1.0',
        clock,
        testHooks: { failBeforeStep: 'backfill' },
      }),
    ).rejects.toBeInstanceOf(PlatformError);
    const row = controlDb.prepare(`SELECT id FROM migration_runs LIMIT 1`).get() as {
      id: string;
    };
    await expect(
      rollbackMigration({
        control: controlDb,
        databases: manager,
        runId: row.id,
        clock,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('runMigration guards', () => {
  it('refuses starting while an interrupted run exists', async () => {
    await seedCustomers();
    await publishSchemaVersion(controlDb, customersV2Additive(), { createdBy: 'u', clock });
    await expect(
      runMigration({
        control: controlDb,
        databases: manager,
        database: 'crm',
        schemaId: 'crm.customers',
        toVersion: '1.1.0',
        clock,
        testHooks: { failBeforeStep: 'expand' },
      }),
    ).rejects.toBeInstanceOf(PlatformError);
    await expect(
      runMigration({
        control: controlDb,
        databases: manager,
        database: 'crm',
        schemaId: 'crm.customers',
        toVersion: '1.1.0',
        clock,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});
