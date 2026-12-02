import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import { canonicalizeSchema, defineSchema, table, t, type SchemaIR } from '@meitheal/schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BusinessDatabaseManager } from '../src/business-db.js';
import { createLogicalDatabase, retireLogicalDatabase } from '../src/databases.js';
import { openControlDb } from '../src/control.js';
import { quoteIdentifier } from '../src/sql-guard.js';
import {
  deploySchema,
  diffPublished,
  getActiveDeployment,
  getSchemaVersion,
  listDeployments,
  listSchemas,
  listSchemaVersions,
  planDeployment,
  publishSchemaVersion,
  saveDraftSchema,
  verifyDeploymentFingerprint,
} from '../src/schema-registry.js';
import type { Clock } from '../src/identity.js';

function schemaV(version: string, extraNullable = false): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version,
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
            name: t.text({ id: 'fld_name' }),
            ...(extraNullable ? { note: t.text({ id: 'fld_note' }).nullable() } : {}),
          },
        }),
        orgs: table('orgs', {
          id: 'tbl_org',
          primaryKey: ['fld_org_id'],
          fields: {
            id: t.uuid({ id: 'fld_org_id' }).unique(),
            name: t.text({ id: 'fld_org_name' }),
          },
        }),
      },
    }),
  );
}

function breakingSchema(version: string): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version,
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
            name: t.text({ id: 'fld_name' }),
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
  dir = mkdtempSync(join(tmpdir(), 'schreg-'));
  databasesDir = join(dir, '.platform', 'databases');
  controlDb = openControlDb(join(dir, 'control.sqlite')).db;
  nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  controlDb
    .prepare(
      `INSERT INTO workspace_metadata (singleton, workspace_id, environment_id, format_version, created_at)
       VALUES (1, 'ws_test', 'env_local', 1, ?)`,
    )
    .run('2026-06-01T12:00:00.000Z');
  manager = new BusinessDatabaseManager({ controlDb, databasesDir, clock });
});

afterEach(async () => {
  await manager.closeAll();
  controlDb.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('schema registry publish', () => {
  it('publishes immutably, is idempotent on same digest, conflicts on different digest', async () => {
    const ir = schemaV('1.0.0');
    const published = await publishSchemaVersion(controlDb, ir, {
      createdBy: 'user_1',
      clock,
      dependencies: [{ schemaId: 'crm.base', version: '1.0.0' }],
    });
    expect(published.status).toBe('published');
    expect(published.createdBy).toBe('user_1');
    expect(published.dependencies).toEqual([{ schemaId: 'crm.base', version: '1.0.0' }]);
    expect(listSchemas(controlDb)).toEqual(['crm.customers']);
    expect(listSchemaVersions(controlDb, 'crm.customers')).toHaveLength(1);

    const again = await publishSchemaVersion(controlDb, ir, {
      createdBy: 'user_2',
      clock,
    });
    expect(again.digest).toBe(published.digest);
    expect(again.createdBy).toBe('user_1'); // unchanged

    expect(() =>
      controlDb
        .prepare(`UPDATE schema_versions SET created_by = 'hacked' WHERE schema_id = ?`)
        .run(ir.id),
    ).toThrow(/immutable/);

    const tweaked = schemaV('1.0.0', true);
    // Force same version different content via raw IR clone with different digest path:
    // publishSchemaVersion with same version but different IR
    await expect(
      publishSchemaVersion(controlDb, tweaked, { createdBy: 'user_1', clock }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('enforces semver bump vs diff classification', async () => {
    await publishSchemaVersion(controlDb, schemaV('1.0.0'), { createdBy: 'u', clock });
    // Dropping a table is breaking — patch bump rejected
    await expect(
      publishSchemaVersion(controlDb, breakingSchema('1.0.1'), { createdBy: 'u', clock }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const major = await publishSchemaVersion(controlDb, breakingSchema('2.0.0'), {
      createdBy: 'u',
      clock,
    });
    expect(major.version).toBe('2.0.0');

    const diff = diffPublished(controlDb, 'crm.customers', '1.0.0', '2.0.0');
    expect(diff.suggestedBump).toBe('major');
  });

  it('allows draft updates until published', async () => {
    const draft1 = await saveDraftSchema(controlDb, schemaV('0.1.0'), {
      createdBy: 'u',
      clock,
    });
    expect(draft1.status).toBe('draft');
    const draft2 = await saveDraftSchema(controlDb, schemaV('0.1.0', true), {
      createdBy: 'u',
      clock,
    });
    expect(draft2.digest).not.toBe(draft1.digest);
    expect(getSchemaVersion(controlDb, 'crm.customers', '0.1.0')?.status).toBe('draft');

    const published = await publishSchemaVersion(controlDb, schemaV('0.1.0', true), {
      createdBy: 'u',
      clock,
    });
    expect(published.status).toBe('published');
    await expect(
      saveDraftSchema(controlDb, schemaV('0.1.0'), { createdBy: 'u', clock }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('schema registry deploy', () => {
  it('plans and deploys with generation numbering; detects drift', async () => {
    createLogicalDatabase(controlDb, { alias: 'crm', databasesDir, clock });
    await publishSchemaVersion(controlDb, schemaV('1.0.0'), { createdBy: 'u', clock });

    const plan = await planDeployment(controlDb, {
      databaseAlias: 'crm',
      schemaId: 'crm.customers',
      version: '1.0.0',
    });
    expect(plan.generation).toBe(1);
    expect(plan.statements.length).toBeGreaterThan(0);
    expect(listDeployments(controlDb, 'crm')).toEqual([]);

    const dep1 = await deploySchema(manager, controlDb, {
      databaseAlias: 'crm',
      schemaId: 'crm.customers',
      version: '1.0.0',
      clock,
    });
    expect(dep1.physicalGeneration).toBe(1);
    expect(getActiveDeployment(controlDb, 'crm', 'crm.customers')?.id).toBe(dep1.id);

    await publishSchemaVersion(controlDb, schemaV('1.1.0', true), { createdBy: 'u', clock });
    const dep2 = await deploySchema(manager, controlDb, {
      databaseAlias: 'crm',
      schemaId: 'crm.customers',
      version: '1.1.0',
      clock,
    });
    expect(dep2.physicalGeneration).toBe(2);
    expect(
      listDeployments(controlDb, 'crm', 'crm.customers').map((d) => d.physicalGeneration),
    ).toEqual([1, 2]);

    const ok = await verifyDeploymentFingerprint(manager, controlDb, dep2.id);
    expect(ok.ok).toBe(true);

    // Drift: drop a column manually
    await manager.run(
      'crm',
      `ALTER TABLE ${quoteIdentifier('tbl_customer_g2')} DROP COLUMN ${quoteIdentifier('fld_name')}`,
    );
    const drifted = await verifyDeploymentFingerprint(manager, controlDb, dep2.id);
    expect(drifted.ok).toBe(false);
    expect(drifted.reasons.some((r) => r.includes('fld_name'))).toBe(true);
  });

  it('removes the new generation if the control-plane record cannot be written (no orphan tables)', async () => {
    createLogicalDatabase(controlDb, { alias: 'crm', databasesDir, clock });
    await publishSchemaVersion(controlDb, schemaV('1.0.0'), { createdBy: 'u', clock });
    controlDb.exec(
      `CREATE TRIGGER block_deploy BEFORE INSERT ON schema_deployments
       BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    await expect(
      deploySchema(manager, controlDb, {
        databaseAlias: 'crm',
        schemaId: 'crm.customers',
        version: '1.0.0',
        clock,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL', details: { compensated: true } });
    const tables = await manager.all(
      'crm',
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'tbl_%'`,
    );
    expect(tables).toEqual([]);
    expect(listDeployments(controlDb, 'crm')).toEqual([]);

    controlDb.exec('DROP TRIGGER block_deploy');
    const ok = await deploySchema(manager, controlDb, {
      databaseAlias: 'crm',
      schemaId: 'crm.customers',
      version: '1.0.0',
      clock,
    });
    expect(ok.physicalGeneration).toBe(1);
  });

  it('refuses retired DB and unknown schema; rolls back failed DDL', async () => {
    createLogicalDatabase(controlDb, { alias: 'crm', databasesDir, clock });
    await publishSchemaVersion(controlDb, schemaV('1.0.0'), { createdBy: 'u', clock });

    retireLogicalDatabase(controlDb, 'crm', clock);
    await expect(
      deploySchema(manager, controlDb, {
        databaseAlias: 'crm',
        schemaId: 'crm.customers',
        version: '1.0.0',
        clock,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // New active DB for rollback test
    createLogicalDatabase(controlDb, { alias: 'crm2', databasesDir, clock });
    const plan = await planDeployment(controlDb, {
      databaseAlias: 'crm2',
      schemaId: 'crm.customers',
      version: '1.0.0',
    });
    const secondCreate = plan.statements.find(
      (s) => s.startsWith('CREATE TABLE') && s.includes('tbl_org_g1'),
    )!;
    // Pre-create second table so deploy fails mid-transaction
    await manager.run('crm2', secondCreate);

    await expect(
      deploySchema(manager, controlDb, {
        databaseAlias: 'crm2',
        schemaId: 'crm.customers',
        version: '1.0.0',
        clock,
      }),
    ).rejects.toBeInstanceOf(PlatformError);

    expect(listDeployments(controlDb, 'crm2')).toEqual([]);
    const tables = await manager.all(
      'crm2',
      `SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'tbl_customer%'`,
    );
    expect(tables).toEqual([]);
  });

  it('rejects unknown schema version on deploy', async () => {
    createLogicalDatabase(controlDb, { alias: 'crm', databasesDir, clock });
    await expect(
      planDeployment(controlDb, {
        databaseAlias: 'crm',
        schemaId: 'crm.customers',
        version: '9.9.9',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
