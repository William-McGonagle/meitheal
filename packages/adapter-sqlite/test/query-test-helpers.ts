import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Query } from '@meitheal/query';
import {
  BusinessDatabaseManager,
  applyPhysicalSchema,
  createLogicalDatabase,
  openControlDb,
  physicalTableName,
  type Clock,
  type PhysicalSchema,
} from '../src/index.js';

/** Escape hatch for branded wire/alias types in tests. */
export function q(query: object): Query {
  return query as Query;
}

export const TABLE = 'tbl_item';
export const F_ID = 'fld_id';
export const F_NAME = 'fld_name';
export const F_AMOUNT = 'fld_amount';
export const F_QTY = 'fld_qty';
export const F_BIG = 'fld_big';
export const F_ACTIVE = 'fld_active';
export const F_META = 'fld_meta';
export const F_OWNER = 'fld_owner';
export const F_RANK = 'fld_rank';

/** Hand-written PhysicalSchema used by query tests (independent of DDL package). */
export function samplePhysical(generation = 1): PhysicalSchema {
  const table = physicalTableName(TABLE, generation);
  return {
    schemaId: 'sch_demo',
    version: '1.0.0',
    generation,
    tables: {
      [TABLE]: {
        tableId: TABLE,
        table,
        fieldOrder: [F_ID, F_NAME, F_AMOUNT, F_QTY, F_BIG, F_ACTIVE, F_META, F_OWNER, F_RANK],
        primaryKey: [F_ID],
        fields: {
          [F_ID]: {
            fieldId: F_ID,
            column: F_ID,
            type: { type: 'text' },
            nullable: false,
            unique: true,
          },
          [F_NAME]: {
            fieldId: F_NAME,
            column: F_NAME,
            type: { type: 'text', nullable: true },
            nullable: true,
            unique: false,
          },
          [F_AMOUNT]: {
            fieldId: F_AMOUNT,
            column: F_AMOUNT,
            type: { type: 'decimal', precision: 10, scale: 2, nullable: true },
            nullable: true,
            unique: false,
          },
          [F_QTY]: {
            fieldId: F_QTY,
            column: F_QTY,
            type: { type: 'integer', nullable: true },
            nullable: true,
            unique: false,
          },
          [F_BIG]: {
            fieldId: F_BIG,
            column: F_BIG,
            type: { type: 'bigint', nullable: true },
            nullable: true,
            unique: false,
          },
          [F_ACTIVE]: {
            fieldId: F_ACTIVE,
            column: F_ACTIVE,
            type: { type: 'boolean' },
            nullable: false,
            unique: false,
          },
          [F_META]: {
            fieldId: F_META,
            column: F_META,
            type: { type: 'json', nullable: true },
            nullable: true,
            unique: false,
          },
          [F_OWNER]: {
            fieldId: F_OWNER,
            column: F_OWNER,
            type: { type: 'text' },
            nullable: false,
            unique: false,
          },
          [F_RANK]: {
            fieldId: F_RANK,
            column: F_RANK,
            type: { type: 'integer', nullable: true },
            nullable: true,
            unique: false,
          },
        },
      },
    },
  };
}

export type Harness = {
  dir: string;
  control: DatabaseSync;
  manager: BusinessDatabaseManager;
  physical: PhysicalSchema;
  clock: Clock;
  tick: (ms?: number) => void;
};

export async function createHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'qexec-'));
  const databasesDir = join(dir, '.platform', 'databases');
  const control = openControlDb(join(dir, 'control.sqlite')).db;
  let t = Date.parse('2026-06-01T12:00:00.000Z');
  const clock: Clock = { now: () => new Date(t) };
  control
    .prepare(
      `INSERT INTO workspace_metadata (singleton, workspace_id, environment_id, format_version, created_at)
       VALUES (1, 'ws_q', 'env_local', 1, ?)`,
    )
    .run('2026-06-01T12:00:00.000Z');
  createLogicalDatabase(control, { alias: 'app', databasesDir, clock });
  const manager = new BusinessDatabaseManager({
    controlDb: control,
    databasesDir,
    clock,
    limits: { busyTimeoutMs: 500, defaultTransactionTimeoutMs: 10_000 },
  });
  const physical = samplePhysical();
  await applyPhysicalSchema(manager, 'app', physical);
  return {
    dir,
    control,
    manager,
    physical,
    clock,
    tick: (ms = 1000) => {
      t += ms;
    },
  };
}

export async function destroyHarness(h: Harness): Promise<void> {
  await h.manager.closeAll();
  h.control.close();
  rmSync(h.dir, { recursive: true, force: true });
}

export function tid(id: string): { type: 'text'; value: string } {
  return { type: 'text', value: id };
}
