/**
 * Data migration engine (spec 05.05–05.07).
 *
 * Moves rows from physical generation N (schema A) to a new generation N+1 (schema B)
 * with a durable control-plane journal. Cross-database sets are sequential and recoverable,
 * never globally atomic.
 *
 * Lock strategy (honest): for the local single-process runner we hold the per-database
 * AsyncMutex for the entire backfill → validate → activate window so source writes cannot
 * race the copy. Concurrent writers wait on the FIFO mutex (they do not fail unless their
 * own timeout / SQLITE_BUSY fires).
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import {
  diffSchemas,
  type FieldIR,
  type FieldTypeIR,
  type SchemaIR,
  type TableIR,
} from '@meitheal/schema';
import { backupDatabase } from './backup.js';
import type { BusinessDatabaseManager, ExclusiveDbOps } from './business-db.js';
import { getLogicalDatabase } from './databases.js';
import { compileSchemaDdl } from './ddl.js';
import type { Clock } from './identity.js';
import { REVISION_COLUMN, physicalTableName } from './physical.js';
import { derivePhysicalSchema } from './physical-derive.js';
import {
  deploymentFingerprint,
  getActiveDeployment,
  getDeployment,
  getSchemaVersion,
  type SchemaDeployment,
} from './schema-registry.js';
import { quoteIdentifier } from './sql-guard.js';
import { encodeValue, type SqliteBindValue, type ValueType } from './value-codecs.js';

const systemClock: Clock = { now: () => new Date() };
const iso = (d: Date): string => d.toISOString();

export const MIGRATION_STEPS = [
  'backup',
  'expand',
  'backfill',
  'validate',
  'activate',
  'contract',
] as const;

export type MigrationStepName = (typeof MIGRATION_STEPS)[number];

export type DurationClass = 'short' | 'medium' | 'long';

export type ColumnMappingFrom =
  | string
  | { readonly constant: string | number | boolean | null }
  | {
      readonly map: string;
      readonly cases: readonly {
        readonly from: string | number | boolean | null;
        readonly to: string | number | boolean | null;
      }[];
      readonly default?: string | number | boolean | null;
    };

export interface ColumnMapping {
  readonly targetFieldId: string;
  readonly from: ColumnMappingFrom;
}

export interface TableColumnMappings {
  readonly tableId: string;
  readonly columns: readonly ColumnMapping[];
}

export interface LockImpactReport {
  /**
   * Local single-process strategy: hold the write mutex for the whole copy/validate/activate
   * window so source writes cannot be lost. Concurrent writers wait on the FIFO mutex.
   */
  readonly strategy: 'hold-write-mutex-for-copy';
  readonly description: string;
  readonly stepsHoldingWriteMutex: readonly MigrationStepName[];
  /** Writers queue on AsyncMutex; they do not fail solely because a migration holds the lock. */
  readonly concurrentWriteBehavior: 'wait-on-mutex';
  readonly estimatedDurationClass: DurationClass;
  readonly estimatedTotalRows: number;
}

export interface PlannedColumnCopy {
  readonly targetFieldId: string;
  readonly kind: 'copy' | 'constant' | 'null' | 'generated' | 'map';
  readonly sourceFieldId?: string;
  readonly constant?: string | number | boolean | null;
  readonly map?: {
    readonly sourceFieldId: string;
    readonly cases: readonly {
      readonly from: string | number | boolean | null;
      readonly to: string | number | boolean | null;
    }[];
    readonly default?: string | number | boolean | null;
  };
}

export interface PlannedTableCopy {
  readonly tableId: string;
  readonly sourceTable: string;
  readonly targetTable: string;
  readonly primaryKey: readonly string[];
  readonly columns: readonly PlannedColumnCopy[];
  readonly estimatedRows: number;
}

export interface MigrationPlan {
  readonly databaseAlias: string;
  readonly databaseId: string;
  readonly schemaId: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly sourceGeneration: number;
  readonly targetGeneration: number;
  readonly sourceFingerprint: string;
  readonly targetFingerprint: string;
  readonly sourceDeploymentId: string;
  readonly targetDdl: readonly string[];
  readonly tables: readonly PlannedTableCopy[];
  readonly lockImpact: LockImpactReport;
}

export interface PlanMigrationOptions {
  readonly control: DatabaseSync;
  readonly databases: BusinessDatabaseManager;
  readonly database: string;
  readonly schemaId: string;
  readonly toVersion: string;
  /** Explicit bounded mappings for needs-mapping / semantic changes. */
  readonly mappings?: readonly TableColumnMappings[];
  readonly clock?: Clock;
}

export type MigrationRunStatus = 'running' | 'completed' | 'failed' | 'rolled_back' | 'interrupted';

export interface MigrationRunReport {
  readonly runId: string;
  readonly status: MigrationRunStatus;
  readonly plan: MigrationPlan;
  readonly completedSteps: readonly MigrationStepName[];
  readonly currentStep: MigrationStepName | null;
  readonly backupPath: string | null;
  readonly targetDeploymentId: string | null;
  readonly lockHeldMs: number | null;
  readonly error: { readonly code: string; readonly message: string } | null;
}

export interface MigrationTestHooks {
  /** Throw after journaling step start, before work. */
  readonly failBeforeStep?: MigrationStepName;
  /** Throw after work, before journaling completion. */
  readonly failAfterStep?: MigrationStepName;
}

export interface RunMigrationOptions extends PlanMigrationOptions {
  readonly dryRun?: boolean;
  /** When true, drop old generation tables after activate (default: keep). */
  readonly contract?: boolean;
  readonly batchSize?: number;
  readonly backupDir?: string;
  readonly testHooks?: MigrationTestHooks;
  readonly setId?: string;
}

export interface GenerationPinContext {
  readonly databaseId: string;
  readonly databaseAlias: string;
  readonly schemaId: string;
  readonly generation: number;
}

export type IsGenerationPinned = (ctx: GenerationPinContext) => boolean | Promise<boolean>;

const DEFAULT_BATCH = 500;

function durationClass(rows: number): DurationClass {
  if (rows <= 1_000) return 'short';
  if (rows <= 50_000) return 'medium';
  return 'long';
}

function fieldTypesCompatible(a: FieldTypeIR, b: FieldTypeIR): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'decimal':
      return b.kind === 'decimal' && a.precision === b.precision && a.scale === b.scale;
    case 'enum':
      return (
        b.kind === 'enum' &&
        a.values.length === b.values.length &&
        a.values.every((v, i) => v === b.values[i])
      );
    case 'text':
      return b.kind === 'text';
    default:
      return true;
  }
}

function fieldToValueType(field: FieldIR): ValueType {
  const n = field.nullable;
  const type = field.type;
  switch (type.kind) {
    case 'uuid':
      return n ? { type: 'uuid', nullable: true } : { type: 'uuid' };
    case 'text':
      return n ? { type: 'text', nullable: true } : { type: 'text' };
    case 'integer':
      return n ? { type: 'integer', nullable: true } : { type: 'integer' };
    case 'bigint':
      return n ? { type: 'bigint', nullable: true } : { type: 'bigint' };
    case 'decimal':
      return n
        ? { type: 'decimal', precision: type.precision, scale: type.scale, nullable: true }
        : { type: 'decimal', precision: type.precision, scale: type.scale };
    case 'boolean':
      return n ? { type: 'boolean', nullable: true } : { type: 'boolean' };
    case 'enum':
      return n
        ? { type: 'enum', values: [...type.values], nullable: true }
        : { type: 'enum', values: [...type.values] };
    case 'json':
      return n ? { type: 'json', nullable: true } : { type: 'json' };
    case 'timestamp':
      return n ? { type: 'timestamp', nullable: true } : { type: 'timestamp' };
    case 'date':
      return n ? { type: 'date', nullable: true } : { type: 'date' };
    default: {
      const _e: never = type;
      return _e;
    }
  }
}

function normalizeMapKey(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'b:1' : 'b:0';
  if (typeof value === 'number') return `n:${value}`;
  if (typeof value === 'bigint') return `n:${value.toString()}`;
  if (typeof value === 'string') return `s:${value}`;
  return `u:${String(value)}`;
}

function rawToMapKey(raw: unknown): string {
  if (raw === null || raw === undefined) return 'null';
  if (raw === 0 || raw === 0n) return 'b:0'; // may also be integer 0; cases use exact normalize
  if (raw === 1 || raw === 1n) return 'b:1';
  if (typeof raw === 'boolean') return raw ? 'b:1' : 'b:0';
  if (typeof raw === 'number') return `n:${raw}`;
  if (typeof raw === 'bigint') return `n:${raw.toString()}`;
  if (typeof raw === 'string') {
    // Also try boolean-ish stored as 0/1 text — keep as string key
    return `s:${raw}`;
  }
  return `u:${String(raw)}`;
}

function lookupMapCase(
  raw: unknown,
  cases: readonly {
    from: string | number | boolean | null;
    to: string | number | boolean | null;
  }[],
  defaultValue: string | number | boolean | null | undefined,
): string | number | boolean | null {
  const keys = new Set([rawToMapKey(raw), normalizeMapKey(raw)]);
  // Boolean stored as INTEGER 0/1: also match boolean cases
  if (raw === 0 || raw === 0n) keys.add(normalizeMapKey(false));
  if (raw === 1 || raw === 1n) keys.add(normalizeMapKey(true));
  if (typeof raw === 'number' || typeof raw === 'bigint') {
    keys.add(normalizeMapKey(Number(raw)));
  }
  for (const c of cases) {
    if (keys.has(normalizeMapKey(c.from))) return c.to;
  }
  if (defaultValue !== undefined) return defaultValue;
  throw new PlatformError('VALIDATION_FAILED', 'column map case not found for source value', {
    details: { reason: 'map-miss' },
  });
}

function tableById(ir: SchemaIR, tableId: string): TableIR | undefined {
  return ir.tables.find((t) => t.id === tableId);
}

function fieldById(table: TableIR, fieldId: string): FieldIR | undefined {
  return table.fields.find((f) => f.id === fieldId);
}

function assertIdent(name: string): string {
  quoteIdentifier(name);
  return name;
}

function needsExplicitMapping(
  source: FieldIR,
  target: FieldIR,
  typeChangePaths: ReadonlySet<string>,
  tableId: string,
): boolean {
  if (!fieldTypesCompatible(source.type, target.type)) return true;
  return typeChangePaths.has(`tables.${tableId}.fields.${target.id}`);
}

/** Paths where an existing field's type/enum changed and needs an explicit bounded map. */
function collectTypeChangePaths(from: SchemaIR, to: SchemaIR): Set<string> {
  const diff = diffSchemas(from, to);
  const paths = new Set<string>();
  for (const c of diff.changes) {
    if (c.code === 'TYPE_CHANGE' || c.code === 'TYPE_LOSSLESS' || c.code === 'ENUM_CHANGE') {
      paths.add(c.path);
    }
  }
  return paths;
}

async function countRows(
  manager: BusinessDatabaseManager,
  alias: string,
  table: string,
): Promise<number> {
  const row = await manager.get(alias, `SELECT count(*) AS n FROM ${quoteIdentifier(table)}`);
  return Number(row?.['n'] ?? 0);
}

function countRowsOps(ops: ExclusiveDbOps, table: string): number {
  const row = ops.get(`SELECT count(*) AS n FROM ${quoteIdentifier(table)}`);
  return Number(row?.['n'] ?? 0);
}

/**
 * Deterministic checksum over PK + selected columns (ordered by PK).
 * Uses sha256 of canonical row text; bigint/decimal survive as stored TEXT/INTEGER.
 */
function tableChecksum(
  ops: ExclusiveDbOps,
  table: string,
  primaryKey: readonly string[],
  columns: readonly string[],
): string {
  const cols = [...primaryKey, ...columns.filter((c) => !primaryKey.includes(c))];
  const uniqueCols = [...new Set(cols)];
  const selectList = uniqueCols.map((c) => quoteIdentifier(c)).join(', ');
  const order = primaryKey.map((c) => quoteIdentifier(c)).join(', ');
  const rows = ops.all(`SELECT ${selectList} FROM ${quoteIdentifier(table)} ORDER BY ${order}`);
  const h = createHash('sha256');
  for (const row of rows) {
    for (const c of uniqueCols) {
      const v = row[c];
      if (v === null || v === undefined) h.update('∅\n', 'utf8');
      else if (typeof v === 'bigint') h.update(`i:${v.toString()}\n`, 'utf8');
      else h.update(`${typeof v}:${String(v)}\n`, 'utf8');
    }
    h.update('\0', 'utf8');
  }
  return `sha256:${h.digest('hex')}`;
}

function buildPlannedColumns(
  sourceTable: TableIR | undefined,
  targetTable: TableIR,
  explicit: readonly ColumnMapping[],
  needsPaths: ReadonlySet<string>,
): PlannedColumnCopy[] {
  const byTarget = new Map(explicit.map((m) => [m.targetFieldId, m]));
  const planned: PlannedColumnCopy[] = [];

  for (const field of targetTable.fields) {
    assertIdent(field.id);
    const mapping = byTarget.get(field.id);
    if (mapping) {
      const from = mapping.from;
      if (typeof from === 'string') {
        assertIdent(from);
        if (!sourceTable || !fieldById(sourceTable, from)) {
          throw new PlatformError(
            'VALIDATION_FAILED',
            `mapping source field not in source schema`,
            { details: { targetFieldId: field.id } },
          );
        }
        planned.push({ targetFieldId: field.id, kind: 'copy', sourceFieldId: from });
      } else if ('constant' in from) {
        planned.push({ targetFieldId: field.id, kind: 'constant', constant: from.constant });
      } else if ('map' in from) {
        assertIdent(from.map);
        if (!sourceTable || !fieldById(sourceTable, from.map)) {
          throw new PlatformError('VALIDATION_FAILED', `map source field not in source schema`, {
            details: { targetFieldId: field.id },
          });
        }
        if (!Array.isArray(from.cases) || from.cases.length === 0) {
          throw new PlatformError('VALIDATION_FAILED', 'map cases must be a non-empty array');
        }
        const mapPlan: PlannedColumnCopy = {
          targetFieldId: field.id,
          kind: 'map',
          map: {
            sourceFieldId: from.map,
            cases: from.cases.map((c) => ({ from: c.from, to: c.to })),
            ...(from.default !== undefined ? { default: from.default } : {}),
          },
        };
        planned.push(mapPlan);
      } else {
        throw new PlatformError('VALIDATION_FAILED', 'unsupported column mapping shape');
      }
      byTarget.delete(field.id);
      continue;
    }

    const sourceField = sourceTable ? fieldById(sourceTable, field.id) : undefined;
    if (sourceField) {
      if (needsExplicitMapping(sourceField, field, needsPaths, targetTable.id)) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          `field requires an explicit bounded column mapping`,
          { details: { tableId: targetTable.id, fieldId: field.id } },
        );
      }
      planned.push({
        targetFieldId: field.id,
        kind: 'copy',
        sourceFieldId: field.id,
      });
      continue;
    }

    // New field
    if (field.nullable) {
      planned.push({ targetFieldId: field.id, kind: 'null' });
    } else if (field.default?.kind === 'literal') {
      planned.push({
        targetFieldId: field.id,
        kind: 'constant',
        constant: field.default.value,
      });
    } else if (field.default?.kind === 'generated') {
      planned.push({ targetFieldId: field.id, kind: 'generated' });
    } else {
      throw new PlatformError(
        'VALIDATION_FAILED',
        `new non-nullable field without default requires an explicit mapping`,
        { details: { tableId: targetTable.id, fieldId: field.id } },
      );
    }
  }

  if (byTarget.size > 0) {
    throw new PlatformError('VALIDATION_FAILED', 'mapping targets unknown field ids', {
      details: { fieldIds: [...byTarget.keys()] },
    });
  }

  return planned;
}

export async function planMigration(options: PlanMigrationOptions): Promise<MigrationPlan> {
  const logical = getLogicalDatabase(options.control, options.database);
  if (!logical) {
    throw new PlatformError('NOT_FOUND', 'Unknown logical database');
  }
  if (logical.status === 'retired') {
    throw new PlatformError('CONFLICT', 'Cannot migrate a retired database');
  }

  const active = getActiveDeployment(options.control, logical.id, options.schemaId);
  if (!active) {
    throw new PlatformError(
      'NOT_FOUND',
      `no active deployment for schema ${options.schemaId} on database`,
    );
  }

  const fromPublished = getSchemaVersion(options.control, options.schemaId, active.version);
  const toPublished = getSchemaVersion(options.control, options.schemaId, options.toVersion);
  if (!fromPublished || fromPublished.status !== 'published') {
    throw new PlatformError('NOT_FOUND', `published source schema not found`);
  }
  if (!toPublished || toPublished.status !== 'published') {
    throw new PlatformError(
      'NOT_FOUND',
      `published target schema ${options.schemaId}@${options.toVersion} not found`,
    );
  }

  const interrupted = options.control
    .prepare(
      `SELECT id FROM migration_runs
       WHERE database_id = ? AND schema_id = ? AND status IN ('running', 'interrupted', 'failed')
       LIMIT 1`,
    )
    .get(logical.id, options.schemaId) as { id: string } | undefined;
  // Planning is allowed even with interrupted runs (dry-run / inspect); runMigration refuses.

  const sourceGen = active.physicalGeneration;
  const maxRow = options.control
    .prepare(
      `SELECT MAX(physical_generation) AS m FROM schema_deployments
       WHERE database_id = ? AND schema_id = ?`,
    )
    .get(logical.id, options.schemaId) as { m: number | null };
  const targetGen = Number(maxRow.m ?? sourceGen) + 1;

  const compiled = compileSchemaDdl(toPublished.definition, targetGen);
  const targetFingerprint = deploymentFingerprint(compiled.statements, toPublished.digest);
  const needsPaths = collectTypeChangePaths(fromPublished.definition, toPublished.definition);

  const mappingsByTable = new Map<string, readonly ColumnMapping[]>();
  for (const tm of options.mappings ?? []) {
    assertIdent(tm.tableId);
    if (mappingsByTable.has(tm.tableId)) {
      throw new PlatformError('VALIDATION_FAILED', 'duplicate table mappings');
    }
    mappingsByTable.set(tm.tableId, tm.columns);
  }

  const tablesUnordered: PlannedTableCopy[] = [];
  let totalRows = 0;
  for (const targetTable of toPublished.definition.tables) {
    const sourceTable = tableById(fromPublished.definition, targetTable.id);
    const sourceName = physicalTableName(targetTable.id, sourceGen);
    const targetName = physicalTableName(targetTable.id, targetGen);
    const estimatedRows = sourceTable
      ? await countRows(options.databases, logical.alias, sourceName)
      : 0;
    totalRows += estimatedRows;
    const columns = buildPlannedColumns(
      sourceTable,
      targetTable,
      mappingsByTable.get(targetTable.id) ?? [],
      needsPaths,
    );
    mappingsByTable.delete(targetTable.id);
    tablesUnordered.push({
      tableId: targetTable.id,
      sourceTable: sourceName,
      targetTable: targetName,
      primaryKey: [...targetTable.primaryKey],
      columns,
      estimatedRows,
    });
  }

  // Parents before children so FK inserts succeed during backfill.
  const tables = orderTablesForBackfill(toPublished.definition, tablesUnordered);

  if (mappingsByTable.size > 0) {
    throw new PlatformError('VALIDATION_FAILED', 'mappings reference unknown tables', {
      details: { tableIds: [...mappingsByTable.keys()] },
    });
  }

  void interrupted;

  const lockImpact: LockImpactReport = {
    strategy: 'hold-write-mutex-for-copy',
    description:
      'Holds the per-database write mutex for backfill, validate, and activate so no source writes are lost during the copy. Concurrent writers wait on the FIFO AsyncMutex (they do not fail solely because the migration holds the lock).',
    stepsHoldingWriteMutex: ['backfill', 'validate', 'activate'],
    concurrentWriteBehavior: 'wait-on-mutex',
    estimatedDurationClass: durationClass(totalRows),
    estimatedTotalRows: totalRows,
  };

  return {
    databaseAlias: logical.alias,
    databaseId: logical.id,
    schemaId: options.schemaId,
    fromVersion: active.version,
    toVersion: options.toVersion,
    sourceGeneration: sourceGen,
    targetGeneration: targetGen,
    sourceFingerprint: active.fingerprint,
    targetFingerprint,
    sourceDeploymentId: active.id,
    targetDdl: compiled.statements,
    tables,
    lockImpact,
  };
}

function journalError(error: unknown): string {
  if (error instanceof PlatformError) {
    return JSON.stringify({ code: error.code, message: error.message });
  }
  return JSON.stringify({ code: 'INTERNAL', message: 'migration failed' });
}

function readPlan(json: string): MigrationPlan {
  return JSON.parse(json) as MigrationPlan;
}

function ensureStepRows(control: DatabaseSync, runId: string): void {
  for (const step of MIGRATION_STEPS) {
    control
      .prepare(
        `INSERT OR IGNORE INTO migration_steps (run_id, step, status) VALUES (?, ?, 'pending')`,
      )
      .run(runId, step);
  }
}

function markStepStarted(
  control: DatabaseSync,
  runId: string,
  step: MigrationStepName,
  at: string,
): void {
  control
    .prepare(
      `UPDATE migration_steps SET status = 'started', started_at = ?, detail_json = NULL
       WHERE run_id = ? AND step = ?`,
    )
    .run(at, runId, step);
  control
    .prepare(
      `UPDATE migration_runs SET current_step = ?, updated_at = ?, status = 'running' WHERE id = ?`,
    )
    .run(step, at, runId);
}

function markStepCompleted(
  control: DatabaseSync,
  runId: string,
  step: MigrationStepName,
  at: string,
  detail?: Record<string, unknown>,
): void {
  control
    .prepare(
      `UPDATE migration_steps
       SET status = 'completed', completed_at = ?, detail_json = ?
       WHERE run_id = ? AND step = ?`,
    )
    .run(at, detail ? JSON.stringify(detail) : null, runId, step);
  control.prepare(`UPDATE migration_runs SET updated_at = ? WHERE id = ?`).run(at, runId);
}

function markStepSkipped(
  control: DatabaseSync,
  runId: string,
  step: MigrationStepName,
  at: string,
): void {
  control
    .prepare(
      `UPDATE migration_steps
       SET status = 'skipped', completed_at = ?
       WHERE run_id = ? AND step = ?`,
    )
    .run(at, runId, step);
}

function markStepFailed(
  control: DatabaseSync,
  runId: string,
  step: MigrationStepName,
  at: string,
  error: unknown,
): void {
  control
    .prepare(
      `UPDATE migration_steps SET status = 'failed', completed_at = ?, detail_json = ?
       WHERE run_id = ? AND step = ?`,
    )
    .run(at, journalError(error), runId, step);
  control
    .prepare(
      `UPDATE migration_runs
       SET status = 'failed', updated_at = ?, error_json = ?, current_step = ?
       WHERE id = ?`,
    )
    .run(at, journalError(error), step, runId);
}

function stepStatus(control: DatabaseSync, runId: string, step: MigrationStepName): string {
  const row = control
    .prepare(`SELECT status FROM migration_steps WHERE run_id = ? AND step = ?`)
    .get(runId, step) as { status: string } | undefined;
  return row?.status ?? 'pending';
}

function completedSteps(control: DatabaseSync, runId: string): MigrationStepName[] {
  const rows = control
    .prepare(
      `SELECT step FROM migration_steps WHERE run_id = ? AND status IN ('completed', 'skipped')`,
    )
    .all(runId) as Array<{ step: string }>;
  const done = new Set(rows.map((r) => r.step));
  return MIGRATION_STEPS.filter((s) => done.has(s));
}

function loadRunReport(control: DatabaseSync, runId: string): MigrationRunReport {
  const row = control
    .prepare(
      `SELECT id, plan_json, status, current_step, backup_path, target_deployment_id,
              lock_held_ms, error_json
       FROM migration_runs WHERE id = ?`,
    )
    .get(runId) as
    | {
        id: string;
        plan_json: string;
        status: string;
        current_step: string | null;
        backup_path: string | null;
        target_deployment_id: string | null;
        lock_held_ms: number | null;
        error_json: string | null;
      }
    | undefined;
  if (!row) {
    throw new PlatformError('NOT_FOUND', `migration run not found`);
  }
  let error: MigrationRunReport['error'] = null;
  if (row.error_json) {
    try {
      const parsed = JSON.parse(row.error_json) as { code?: string; message?: string };
      error = {
        code: String(parsed.code ?? 'INTERNAL'),
        message: String(parsed.message ?? 'migration failed'),
      };
    } catch {
      error = { code: 'INTERNAL', message: 'migration failed' };
    }
  }
  return {
    runId: row.id,
    status: row.status as MigrationRunStatus,
    plan: readPlan(row.plan_json),
    completedSteps: completedSteps(control, runId),
    currentStep: (row.current_step as MigrationStepName | null) ?? null,
    backupPath: row.backup_path,
    targetDeploymentId: row.target_deployment_id,
    lockHeldMs: row.lock_held_ms === null ? null : Number(row.lock_held_ms),
    error,
  };
}

async function verifySourceFingerprint(
  manager: BusinessDatabaseManager,
  control: DatabaseSync,
  plan: MigrationPlan,
): Promise<void> {
  const deployment = getDeployment(control, plan.sourceDeploymentId);
  if (!deployment) {
    throw new PlatformError('CONFLICT', 'source deployment missing; cannot verify fingerprint');
  }
  if (deployment.fingerprint !== plan.sourceFingerprint) {
    throw new PlatformError(
      'CONFLICT',
      'live generation fingerprint does not match the migration plan (drift)',
      { details: { reason: 'fingerprint-drift' } },
    );
  }
  const published = getSchemaVersion(control, deployment.schemaId, deployment.version);
  if (!published) {
    throw new PlatformError('CONFLICT', 'source schema version missing');
  }
  const compiled = compileSchemaDdl(published.definition, deployment.physicalGeneration);
  const expected = deploymentFingerprint(compiled.statements, published.digest);
  if (expected !== deployment.fingerprint) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      'stored deployment fingerprint does not match recomputed DDL (drift)',
      { details: { reason: 'fingerprint-recompute-drift' } },
    );
  }
  for (const table of Object.values(compiled.physical.tables)) {
    const info = await manager.all(
      plan.databaseAlias,
      `PRAGMA table_info(${quoteIdentifier(table.table)})`,
    );
    if (info.length === 0) {
      throw new PlatformError(
        'CONFLICT',
        `source physical table missing (drift): refuse to migrate`,
        { details: { reason: 'missing-table' } },
      );
    }
    const liveCols = new Set(info.map((r) => String(r['name'])));
    const expectedCols = new Set([...table.fieldOrder, REVISION_COLUMN]);
    for (const col of expectedCols) {
      if (!liveCols.has(col)) {
        throw new PlatformError(
          'CONFLICT',
          'source physical columns drifted from the published schema',
          { details: { reason: 'missing-column' } },
        );
      }
    }
    for (const col of liveCols) {
      if (!expectedCols.has(col)) {
        throw new PlatformError(
          'CONFLICT',
          'source physical table has unexpected columns (drift)',
          { details: { reason: 'extra-column' } },
        );
      }
    }
  }
}

function materializeGenerated(field: FieldIR, clock: Clock): string | number | boolean {
  const def = field.default;
  if (!def || def.kind !== 'generated') {
    throw new PlatformError('INTERNAL', 'expected generated default');
  }
  if (def.value === 'uuid') return randomUUID();
  return iso(clock.now());
}

function encodeTargetValue(
  field: FieldIR,
  value: string | number | boolean | null,
): SqliteBindValue {
  return encodeValue(fieldToValueType(field), value);
}

function resolveColumnValue(
  planned: PlannedColumnCopy,
  sourceRow: Record<string, unknown>,
  targetField: FieldIR,
  clock: Clock,
): SqliteBindValue {
  switch (planned.kind) {
    case 'copy': {
      const src = planned.sourceFieldId!;
      const raw = sourceRow[src];
      if (raw === undefined) {
        throw new PlatformError('INTERNAL', 'missing source column during backfill');
      }
      // Pass through already-encoded SQLite values for compatible copies.
      if (raw === null) {
        if (!targetField.nullable) {
          throw new PlatformError('VALIDATION_FAILED', 'null in non-nullable target column');
        }
        return null;
      }
      return raw as SqliteBindValue;
    }
    case 'null':
      return null;
    case 'constant':
      return encodeTargetValue(targetField, planned.constant ?? null);
    case 'generated':
      return encodeTargetValue(targetField, materializeGenerated(targetField, clock));
    case 'map': {
      const map = planned.map!;
      const raw = sourceRow[map.sourceFieldId];
      const mapped = lookupMapCase(raw, map.cases, map.default);
      return encodeTargetValue(targetField, mapped);
    }
    default: {
      const _e: never = planned.kind;
      return _e;
    }
  }
}

/** Topological order by same-db FK references (referenced tables first). */
function orderTablesForBackfill(
  ir: SchemaIR,
  tables: readonly PlannedTableCopy[],
): PlannedTableCopy[] {
  const byId = new Map(tables.map((t) => [t.tableId, t]));
  const deps = new Map<string, Set<string>>();
  for (const table of ir.tables) {
    const refs = new Set<string>();
    for (const field of table.fields) {
      if (field.references?.kind === 'same-db' && byId.has(field.references.tableId)) {
        if (field.references.tableId !== table.id) refs.add(field.references.tableId);
      }
    }
    deps.set(table.id, refs);
  }
  const ordered: PlannedTableCopy[] = [];
  const seen = new Set<string>();
  const visit = (id: string): void => {
    if (seen.has(id) || !byId.has(id)) return;
    seen.add(id);
    for (const dep of deps.get(id) ?? []) visit(dep);
    ordered.push(byId.get(id)!);
  };
  for (const t of tables) visit(t.tableId);
  return ordered;
}

function checksumDataColumns(planTable: PlannedTableCopy): string[] {
  // Include every planned target column so post-activate writes to defaulted/null
  // columns are still detected for rollback gating.
  return planTable.columns.map((c) => c.targetFieldId);
}

function pkSourceColumns(planTable: PlannedTableCopy): string[] {
  return planTable.primaryKey.map((pk) => {
    const planned = planTable.columns.find((p) => p.targetFieldId === pk);
    if (planned?.kind === 'copy' && planned.sourceFieldId) return planned.sourceFieldId;
    if (planned?.kind === 'map' && planned.map) return planned.map.sourceFieldId;
    return pk;
  });
}

function backfillTable(
  ops: ExclusiveDbOps,
  planTable: PlannedTableCopy,
  targetIr: TableIR,
  clock: Clock,
  batchSize: number,
): { rowsCopied: number } {
  // Idempotent restart: clear target then copy.
  ops.run(`DELETE FROM ${quoteIdentifier(planTable.targetTable)}`);

  const info = ops.all(`PRAGMA table_info(${quoteIdentifier(planTable.sourceTable)})`);
  if (info.length === 0) {
    return { rowsCopied: 0 };
  }

  const sourceCols = new Set<string>();
  for (const c of planTable.columns) {
    if (c.kind === 'copy' && c.sourceFieldId) sourceCols.add(c.sourceFieldId);
    if (c.kind === 'map' && c.map) sourceCols.add(c.map.sourceFieldId);
  }
  sourceCols.add(REVISION_COLUMN);
  for (const pk of pkSourceColumns(planTable)) sourceCols.add(pk);

  const selectCols = [...sourceCols];
  const order = pkSourceColumns(planTable).map((c) => quoteIdentifier(c));

  const targetFields = new Map(targetIr.fields.map((f) => [f.id, f]));
  const insertCols = [...planTable.columns.map((c) => c.targetFieldId), REVISION_COLUMN];
  const placeholders = insertCols.map(() => '?').join(', ');
  const insertSql = `INSERT INTO ${quoteIdentifier(planTable.targetTable)} (${insertCols
    .map((c) => quoteIdentifier(c))
    .join(', ')}) VALUES (${placeholders})`;

  let rowsCopied = 0;
  let lastKey: unknown[] | null = null;
  const pkSource = pkSourceColumns(planTable);

  for (;;) {
    let sql: string;
    let params: unknown[];
    if (lastKey === null) {
      sql = `SELECT ${selectCols.map((c) => quoteIdentifier(c)).join(', ')}
             FROM ${quoteIdentifier(planTable.sourceTable)}
             ORDER BY ${order.join(', ')}
             LIMIT ?`;
      params = [batchSize];
    } else {
      const tuple = pkSource.map((c) => quoteIdentifier(c)).join(', ');
      const cmp = pkSource.map(() => '?').join(', ');
      sql = `SELECT ${selectCols.map((c) => quoteIdentifier(c)).join(', ')}
             FROM ${quoteIdentifier(planTable.sourceTable)}
             WHERE (${tuple}) > (${cmp})
             ORDER BY ${order.join(', ')}
             LIMIT ?`;
      params = [...lastKey, batchSize];
    }

    const batch = ops.all(sql, params);
    if (batch.length === 0) break;

    for (const sourceRow of batch) {
      const values: SqliteBindValue[] = [];
      for (const col of planTable.columns) {
        const field = targetFields.get(col.targetFieldId);
        if (!field) {
          throw new PlatformError('INTERNAL', 'missing target field during backfill');
        }
        values.push(resolveColumnValue(col, sourceRow, field, clock));
      }
      const rev = sourceRow[REVISION_COLUMN];
      values.push(typeof rev === 'bigint' ? rev : Number(rev ?? 1));
      try {
        ops.run(insertSql, values);
      } catch (error) {
        if (error instanceof PlatformError) throw error;
        throw new PlatformError(
          'VALIDATION_FAILED',
          'backfill insert failed (constraint or type violation)',
          { cause: error, details: { tableId: planTable.tableId } },
        );
      }
      rowsCopied += 1;
    }

    const last = batch[batch.length - 1]!;
    lastKey = pkSource.map((c) => last[c]);

    if (batch.length < batchSize) break;
  }

  return { rowsCopied };
}

function validateMigration(
  ops: ExclusiveDbOps,
  plan: MigrationPlan,
  toIr: SchemaIR,
): { checksums: Record<string, string>; rowCounts: Record<string, number> } {
  void toIr;
  const integrity = ops.get(`PRAGMA integrity_check`) as Record<string, unknown> | undefined;
  const ok = integrity?.['integrity_check'] ?? Object.values(integrity ?? {})[0];
  if (ok !== 'ok') {
    throw new PlatformError('VALIDATION_FAILED', 'PRAGMA integrity_check failed', {
      details: { reason: 'integrity_check' },
    });
  }

  const fkViolations = ops.all(`PRAGMA foreign_key_check`);
  if (fkViolations.length > 0) {
    throw new PlatformError('VALIDATION_FAILED', 'foreign key check failed on target generation', {
      details: { reason: 'foreign_key_check', count: fkViolations.length },
    });
  }

  const checksums: Record<string, string> = {};
  const rowCounts: Record<string, number> = {};

  for (const t of plan.tables) {
    const sourceInfo = ops.all(`PRAGMA table_info(${quoteIdentifier(t.sourceTable)})`);
    const targetCount = countRowsOps(ops, t.targetTable);
    const sourceCount = sourceInfo.length === 0 ? 0 : countRowsOps(ops, t.sourceTable);
    if (targetCount !== sourceCount) {
      throw new PlatformError('VALIDATION_FAILED', `row count mismatch for table ${t.tableId}`, {
        details: { reason: 'row-count', source: sourceCount, target: targetCount },
      });
    }
    rowCounts[t.tableId] = targetCount;

    // PK uniqueness: distinct PK tuples must equal row count
    if (t.primaryKey.length > 0 && targetCount > 0) {
      const pkList = t.primaryKey.map((c) => quoteIdentifier(c)).join(', ');
      const distinct = ops.get(
        `SELECT count(*) AS n FROM (
           SELECT 1 FROM ${quoteIdentifier(t.targetTable)} GROUP BY ${pkList}
         )`,
      );
      if (Number(distinct?.['n'] ?? 0) !== targetCount) {
        throw new PlatformError('VALIDATION_FAILED', `primary key uniqueness failed`, {
          details: { reason: 'pk-unique', tableId: t.tableId },
        });
      }
    }

    checksums[t.tableId] = tableChecksum(
      ops,
      t.targetTable,
      [...t.primaryKey],
      checksumDataColumns(t),
    );
  }

  return { checksums, rowCounts };
}

function activateBinding(
  control: DatabaseSync,
  plan: MigrationPlan,
  clock: Clock,
  appliedMigrationIds: readonly string[],
): string {
  const id = `dep_${randomBytes(16).toString('hex')}`;
  const at = iso(clock.now());
  control.exec('BEGIN IMMEDIATE');
  try {
    control
      .prepare(
        `UPDATE schema_deployments SET status = 'superseded'
         WHERE database_id = ? AND schema_id = ? AND status = 'active'`,
      )
      .run(plan.databaseId, plan.schemaId);
    control
      .prepare(
        `INSERT INTO schema_deployments
           (id, database_id, schema_id, version, physical_generation, fingerprint,
            applied_migration_ids, deployed_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
      )
      .run(
        id,
        plan.databaseId,
        plan.schemaId,
        plan.toVersion,
        plan.targetGeneration,
        plan.targetFingerprint,
        JSON.stringify(appliedMigrationIds),
        at,
      );
    control.exec('COMMIT');
  } catch (error) {
    if (control.isTransaction) controlExecRollback(control);
    throw error;
  }
  return id;
}

function controlExecRollback(control: DatabaseSync): void {
  try {
    control.exec('ROLLBACK');
  } catch {
    /* ignore */
  }
}

function dropGenerationTables(ops: ExclusiveDbOps, ir: SchemaIR, generation: number): void {
  const physical = derivePhysicalSchema(ir, generation);
  const tables = Object.values(physical.tables)
    .map((t) => t.table)
    .reverse();
  for (const table of tables) {
    ops.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(table)}`);
  }
  // Drop indexes are cascade with table in SQLite
}

async function runSteps(
  options: RunMigrationOptions,
  runId: string,
  plan: MigrationPlan,
  resume: boolean,
): Promise<MigrationRunReport> {
  const clock = options.clock ?? systemClock;
  const control = options.control;
  const manager = options.databases;
  const batchSize = options.batchSize ?? DEFAULT_BATCH;
  const hooks = options.testHooks;
  const doContract = options.contract === true;

  const toPublished = getSchemaVersion(control, plan.schemaId, plan.toVersion);
  if (!toPublished) {
    throw new PlatformError('NOT_FOUND', 'target schema missing');
  }
  const fromPublished = getSchemaVersion(control, plan.schemaId, plan.fromVersion);
  if (!fromPublished) {
    throw new PlatformError('NOT_FOUND', 'source schema missing');
  }

  const maybeFail = (when: 'before' | 'after', step: MigrationStepName): void => {
    if (when === 'before' && hooks?.failBeforeStep === step) {
      throw new PlatformError('INTERNAL', `test hook failBeforeStep:${step}`);
    }
    if (when === 'after' && hooks?.failAfterStep === step) {
      throw new PlatformError('INTERNAL', `test hook failAfterStep:${step}`);
    }
  };

  const runStep = async (
    step: MigrationStepName,
    work: () => Promise<Record<string, unknown> | void>,
    skip = false,
  ): Promise<void> => {
    const status = stepStatus(control, runId, step);
    if (status === 'completed' || status === 'skipped') return;
    const at = iso(clock.now());
    if (skip) {
      markStepSkipped(control, runId, step, at);
      return;
    }
    markStepStarted(control, runId, step, at);
    maybeFail('before', step);
    try {
      const detail = await work();
      maybeFail('after', step);
      markStepCompleted(control, runId, step, iso(clock.now()), detail ?? undefined);
    } catch (error) {
      markStepFailed(control, runId, step, iso(clock.now()), error);
      // Mark run interrupted-capable
      control
        .prepare(
          `UPDATE migration_runs SET status = 'interrupted', updated_at = ? WHERE id = ? AND status = 'failed'`,
        )
        .run(iso(clock.now()), runId);
      throw error;
    }
  };

  await verifySourceFingerprint(manager, control, plan);

  // backup
  await runStep('backup', async () => {
    const base =
      options.backupDir ??
      join(manager.resolvePath(plan.databaseAlias), '..', '..', 'migration-backups');
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const dest = join(base, `${runId}.sqlite`);
    if (existsSync(dest)) {
      if (resume) {
        return { path: dest, resumed: true };
      }
      throw new PlatformError('CONFLICT', 'migration backup destination already exists');
    }
    await backupDatabase(manager, plan.databaseAlias, dest);
    control
      .prepare(`UPDATE migration_runs SET backup_path = ?, updated_at = ? WHERE id = ?`)
      .run(dest, iso(clock.now()), runId);
    try {
      chmodSync(dest, 0o600);
    } catch {
      /* best-effort */
    }
    return { path: dest };
  });

  // expand — create target generation DDL (empty)
  await runStep('expand', async () => {
    await manager.withWriteLock(plan.databaseAlias, (ops) => {
      // If restarting, drop partial target tables first
      dropGenerationTables(ops, toPublished.definition, plan.targetGeneration);
      for (const stmt of plan.targetDdl) {
        ops.exec(stmt);
      }
    });
    return { generation: plan.targetGeneration };
  });

  // backfill + validate + activate under one write lock
  const lockedStepsPending =
    stepStatus(control, runId, 'backfill') !== 'completed' ||
    stepStatus(control, runId, 'validate') !== 'completed' ||
    stepStatus(control, runId, 'activate') !== 'completed';

  if (lockedStepsPending) {
    const lockStarted = Date.now();
    await manager.withWriteLock(plan.databaseAlias, async (ops) => {
      await runStep('backfill', async () => {
        const copied: Record<string, number> = {};
        for (const t of plan.tables) {
          const targetIr = tableById(toPublished.definition, t.tableId);
          if (!targetIr) {
            throw new PlatformError('INTERNAL', 'missing target table IR');
          }
          const result = backfillTable(ops, t, targetIr, clock, batchSize);
          copied[t.tableId] = result.rowsCopied;
        }
        return { copied };
      });

      await runStep('validate', async () => {
        const compiled = compileSchemaDdl(toPublished.definition, plan.targetGeneration);
        const fp = deploymentFingerprint(compiled.statements, toPublished.digest);
        if (fp !== plan.targetFingerprint) {
          throw new PlatformError(
            'VALIDATION_FAILED',
            'target fingerprint does not match migration plan',
            { details: { reason: 'target-fingerprint' } },
          );
        }
        for (const table of Object.values(compiled.physical.tables)) {
          const info = ops.all(`PRAGMA table_info(${quoteIdentifier(table.table)})`);
          if (info.length === 0) {
            throw new PlatformError('VALIDATION_FAILED', 'target table missing after expand');
          }
        }
        return validateMigration(ops, plan, toPublished.definition);
      });

      await runStep('activate', async () => {
        // Idempotent resume: if we already switched the binding, do not insert again.
        const existing = control
          .prepare(
            `SELECT target_deployment_id, post_activate_checksums_json FROM migration_runs WHERE id = ?`,
          )
          .get(runId) as {
          target_deployment_id: string | null;
          post_activate_checksums_json: string | null;
        };
        if (existing.target_deployment_id) {
          const dep = getDeployment(control, existing.target_deployment_id);
          if (dep?.status === 'active' && dep.physicalGeneration === plan.targetGeneration) {
            return { deploymentId: existing.target_deployment_id, resumed: true };
          }
        }
        const result = validateMigration(ops, plan, toPublished.definition);
        const depId = activateBinding(control, plan, clock, [runId]);
        control
          .prepare(
            `UPDATE migration_runs
             SET target_deployment_id = ?, post_activate_checksums_json = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(depId, JSON.stringify(result.checksums), iso(clock.now()), runId);
        return { deploymentId: depId };
      });
    });
    const lockHeldMs = Date.now() - lockStarted;
    control
      .prepare(`UPDATE migration_runs SET lock_held_ms = ?, updated_at = ? WHERE id = ?`)
      .run(lockHeldMs, iso(clock.now()), runId);
  }

  await runStep(
    'contract',
    async () => {
      await manager.withWriteLock(plan.databaseAlias, (ops) => {
        dropGenerationTables(ops, fromPublished.definition, plan.sourceGeneration);
      });
      control
        .prepare(
          `UPDATE schema_deployments SET status = 'retired' WHERE id = ? AND status = 'superseded'`,
        )
        .run(plan.sourceDeploymentId);
      return { retiredGeneration: plan.sourceGeneration };
    },
    !doContract,
  );

  const doneAt = iso(clock.now());
  control
    .prepare(
      `UPDATE migration_runs
       SET status = 'completed', current_step = NULL, completed_at = ?, updated_at = ?, error_json = NULL
       WHERE id = ?`,
    )
    .run(doneAt, doneAt, runId);

  return loadRunReport(control, runId);
}

/**
 * Plan and optionally execute a migration. Dry run returns the plan only — no journal rows,
 * no backup files, no generation DDL.
 */
export async function runMigration(options: RunMigrationOptions): Promise<{
  readonly plan: MigrationPlan;
  readonly report: MigrationRunReport | null;
}> {
  const control = options.control;
  const clock = options.clock ?? systemClock;

  // Idempotent: already on the target version after a completed run.
  if (options.dryRun !== true) {
    const logicalEarly = getLogicalDatabase(control, options.database);
    if (logicalEarly) {
      const activeEarly = getActiveDeployment(control, logicalEarly.id, options.schemaId);
      if (activeEarly?.version === options.toVersion) {
        const completedEarly = control
          .prepare(
            `SELECT id FROM migration_runs
             WHERE database_id = ? AND schema_id = ? AND to_version = ?
               AND status = 'completed'
             ORDER BY created_at DESC LIMIT 1`,
          )
          .get(logicalEarly.id, options.schemaId, options.toVersion) as { id: string } | undefined;
        if (completedEarly) {
          const report = loadRunReport(control, completedEarly.id);
          return { plan: report.plan, report };
        }
      }
    }
  }

  const plan = await planMigration(options);
  if (options.dryRun === true) {
    return { plan, report: null };
  }

  const blocking = control
    .prepare(
      `SELECT id, status FROM migration_runs
       WHERE database_id = ? AND schema_id = ?
         AND status IN ('running', 'interrupted')
       LIMIT 1`,
    )
    .get(plan.databaseId, plan.schemaId) as { id: string; status: string } | undefined;
  if (blocking) {
    throw new PlatformError(
      'CONFLICT',
      'an interrupted or running migration exists; call recoverMigrations first',
      { details: { runId: blocking.id, status: blocking.status } },
    );
  }

  const runId = `mig_${randomBytes(16).toString('hex')}`;
  const at = iso(clock.now());
  control
    .prepare(
      `INSERT INTO migration_runs (
         id, database_id, schema_id, from_version, to_version,
         source_generation, target_generation, source_fingerprint, target_fingerprint,
         plan_json, status, source_deployment_id, options_json, set_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
    )
    .run(
      runId,
      plan.databaseId,
      plan.schemaId,
      plan.fromVersion,
      plan.toVersion,
      plan.sourceGeneration,
      plan.targetGeneration,
      plan.sourceFingerprint,
      plan.targetFingerprint,
      JSON.stringify(plan),
      plan.sourceDeploymentId,
      JSON.stringify({
        contract: options.contract === true,
        batchSize: options.batchSize ?? DEFAULT_BATCH,
      }),
      options.setId ?? null,
      at,
      at,
    );
  ensureStepRows(control, runId);

  try {
    const report = await runSteps(options, runId, plan, false);
    return { plan, report };
  } catch (error) {
    if (!(error instanceof PlatformError)) {
      throw new PlatformError('INTERNAL', 'migration failed', { cause: error });
    }
    throw error;
  }
}

export async function recoverMigrations(options: {
  readonly control: DatabaseSync;
  readonly databases: BusinessDatabaseManager;
  readonly clock?: Clock;
  readonly batchSize?: number;
  readonly testHooks?: MigrationTestHooks;
  readonly isGenerationPinned?: IsGenerationPinned;
}): Promise<readonly MigrationRunReport[]> {
  const rows = options.control
    .prepare(
      `SELECT id, plan_json, options_json FROM migration_runs
       WHERE status IN ('running', 'interrupted', 'failed')
       ORDER BY created_at`,
    )
    .all() as Array<{ id: string; plan_json: string; options_json: string }>;

  const reports: MigrationRunReport[] = [];
  for (const row of rows) {
    const plan = readPlan(row.plan_json);
    const opts = ((): { contract?: boolean; batchSize?: number } => {
      try {
        return JSON.parse(row.options_json) as { contract?: boolean; batchSize?: number };
      } catch {
        return {};
      }
    })();
    // Roll forward from last completed step. If activate completed, finish contract/complete.
    // If validate failed, backfill is restartable. If expand partially applied, expand restarts.
    const resumeOpts: RunMigrationOptions = {
      control: options.control,
      databases: options.databases,
      database: plan.databaseAlias,
      schemaId: plan.schemaId,
      toVersion: plan.toVersion,
      contract: opts.contract === true,
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      ...((options.batchSize ?? opts.batchSize) !== undefined
        ? { batchSize: options.batchSize ?? opts.batchSize }
        : {}),
      ...(options.testHooks !== undefined ? { testHooks: options.testHooks } : {}),
    };

    // Roll forward: activate is idempotent if the binding was already switched
    // (e.g. crash after activate work but before journaling completion).
    try {
      const report = await runSteps(resumeOpts, row.id, plan, true);
      reports.push(report);
    } catch (error) {
      reports.push(loadRunReport(options.control, row.id));
      if (error instanceof PlatformError && error.code === 'CONFLICT') throw error;
      // Leave failed/interrupted for operator; continue other runs
    }
  }
  return reports;
}

export interface MigrationSetMemberResult {
  readonly database: string;
  readonly schemaId: string;
  readonly toVersion: string;
  readonly status: 'completed' | 'failed' | 'pending';
  readonly runId?: string;
  readonly error?: { readonly code: string; readonly message: string };
  readonly recoveryHint?: string;
}

export interface MigrationSetReport {
  readonly setId: string;
  readonly status: 'completed' | 'failed' | 'interrupted';
  readonly members: readonly MigrationSetMemberResult[];
}

/**
 * Run migrations sequentially across databases. NOT globally atomic: stops at first failure
 * and reports which members finished, which failed, and how to recover.
 */
export async function runMigrationSet(options: {
  readonly control: DatabaseSync;
  readonly databases: BusinessDatabaseManager;
  readonly members: readonly {
    readonly database: string;
    readonly schemaId: string;
    readonly toVersion: string;
    readonly mappings?: readonly TableColumnMappings[];
    readonly contract?: boolean;
  }[];
  readonly clock?: Clock;
  readonly batchSize?: number;
  readonly testHooks?: MigrationTestHooks;
}): Promise<MigrationSetReport> {
  const clock = options.clock ?? systemClock;
  const setId = `mset_${randomBytes(12).toString('hex')}`;
  const at = iso(clock.now());
  options.control
    .prepare(
      `INSERT INTO migration_sets (id, status, plan_json, created_at, updated_at)
       VALUES (?, 'running', ?, ?, ?)`,
    )
    .run(setId, JSON.stringify(options.members), at, at);

  const results: MigrationSetMemberResult[] = options.members.map((m) => ({
    database: m.database,
    schemaId: m.schemaId,
    toVersion: m.toVersion,
    status: 'pending' as const,
  }));

  for (let i = 0; i < options.members.length; i++) {
    const member = options.members[i]!;
    try {
      const { report } = await runMigration({
        control: options.control,
        databases: options.databases,
        database: member.database,
        schemaId: member.schemaId,
        toVersion: member.toVersion,
        clock,
        setId,
        ...(member.mappings !== undefined ? { mappings: member.mappings } : {}),
        ...(member.contract !== undefined ? { contract: member.contract } : {}),
        ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
        ...(options.testHooks !== undefined ? { testHooks: options.testHooks } : {}),
      });
      results[i] = {
        database: member.database,
        schemaId: member.schemaId,
        toVersion: member.toVersion,
        status: 'completed',
        ...(report ? { runId: report.runId } : {}),
      };
    } catch (error) {
      const pe =
        error instanceof PlatformError
          ? error
          : new PlatformError('INTERNAL', 'migration set member failed', { cause: error });
      const runRow = options.control
        .prepare(
          `SELECT id FROM migration_runs WHERE set_id = ? AND database_id = (
             SELECT id FROM logical_databases WHERE alias = ? OR id = ?
           ) ORDER BY created_at DESC LIMIT 1`,
        )
        .get(setId, member.database, member.database) as { id: string } | undefined;
      results[i] = {
        database: member.database,
        schemaId: member.schemaId,
        toVersion: member.toVersion,
        status: 'failed',
        ...(runRow ? { runId: runRow.id } : {}),
        error: { code: pe.code, message: pe.message },
        recoveryHint: runRow
          ? `Call recoverMigrations() to resume run ${runRow.id}, or rollbackMigration if activated.`
          : 'Inspect control migration_runs for this set_id; fix the failure then recoverMigrations().',
      };
      const failAt = iso(clock.now());
      options.control
        .prepare(
          `UPDATE migration_sets
           SET status = 'failed', error_json = ?, updated_at = ?, completed_at = ?
           WHERE id = ?`,
        )
        .run(journalError(pe), failAt, failAt, setId);
      return { setId, status: 'failed', members: results };
    }
  }

  const doneAt = iso(clock.now());
  options.control
    .prepare(
      `UPDATE migration_sets SET status = 'completed', updated_at = ?, completed_at = ? WHERE id = ?`,
    )
    .run(doneAt, doneAt, setId);
  return { setId, status: 'completed', members: results };
}

export async function rollbackMigration(options: {
  readonly control: DatabaseSync;
  readonly databases: BusinessDatabaseManager;
  readonly runId: string;
  readonly acknowledgeDataLoss?: boolean;
  readonly clock?: Clock;
}): Promise<MigrationRunReport> {
  const control = options.control;
  const clock = options.clock ?? systemClock;
  const row = control
    .prepare(
      `SELECT id, plan_json, status, target_deployment_id, source_deployment_id,
              post_activate_checksums_json
       FROM migration_runs WHERE id = ?`,
    )
    .get(options.runId) as
    | {
        id: string;
        plan_json: string;
        status: string;
        target_deployment_id: string | null;
        source_deployment_id: string;
        post_activate_checksums_json: string | null;
      }
    | undefined;
  if (!row) throw new PlatformError('NOT_FOUND', 'migration run not found');
  if (row.status === 'rolled_back') {
    return loadRunReport(control, row.id);
  }
  if (row.status !== 'completed') {
    throw new PlatformError(
      'CONFLICT',
      'rollback is only allowed for completed migrations (use recoverMigrations for interrupted runs)',
    );
  }

  const plan = readPlan(row.plan_json);
  const sourceDep = getDeployment(control, row.source_deployment_id);
  if (!sourceDep || sourceDep.status === 'retired') {
    throw new PlatformError(
      'CONFLICT',
      'prior generation is not available for rollback (retired or missing)',
    );
  }

  const fromPublished = getSchemaVersion(control, plan.schemaId, plan.fromVersion);
  if (!fromPublished) {
    throw new PlatformError('CONFLICT', 'prior schema contract is missing');
  }

  // Prior tables must still exist
  const physical = derivePhysicalSchema(fromPublished.definition, plan.sourceGeneration);
  for (const table of Object.values(physical.tables)) {
    const info = await options.databases.all(
      plan.databaseAlias,
      `PRAGMA table_info(${quoteIdentifier(table.table)})`,
    );
    if (info.length === 0) {
      throw new PlatformError(
        'CONFLICT',
        'prior generation tables are missing; cannot rollback binding',
      );
    }
  }

  // Detect writes to new generation after activation
  if (row.post_activate_checksums_json && row.target_deployment_id) {
    const stored = JSON.parse(row.post_activate_checksums_json) as Record<string, string>;
    const drift = await options.databases.withWriteLock(plan.databaseAlias, (ops) => {
      for (const t of plan.tables) {
        const now = tableChecksum(ops, t.targetTable, [...t.primaryKey], checksumDataColumns(t));
        if (stored[t.tableId] !== now) return true;
      }
      return false;
    });
    if (drift && options.acknowledgeDataLoss !== true) {
      throw new PlatformError(
        'CONFLICT',
        'writes occurred on the new generation after activation; pass acknowledgeDataLoss: true to switch the binding back (new generation tables are kept for forensic recovery)',
        { details: { reason: 'post-activate-writes' } },
      );
    }
  }

  const at = iso(clock.now());
  control.exec('BEGIN IMMEDIATE');
  try {
    if (row.target_deployment_id) {
      control
        .prepare(`UPDATE schema_deployments SET status = 'forensic' WHERE id = ?`)
        .run(row.target_deployment_id);
    }
    control
      .prepare(`UPDATE schema_deployments SET status = 'active' WHERE id = ?`)
      .run(row.source_deployment_id);
    control
      .prepare(
        `UPDATE migration_runs
         SET status = 'rolled_back', updated_at = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(at, at, row.id);
    control.exec('COMMIT');
  } catch (error) {
    controlExecRollback(control);
    throw new PlatformError('INTERNAL', 'rollback failed to switch binding', { cause: error });
  }

  return loadRunReport(control, row.id);
}

/**
 * Restore the pre-migration backup into a NEW directory under the databases area.
 * Never overwrites the live database file. Requires confirm: true.
 */
export function restoreBackupToNewDirectory(options: {
  readonly control: DatabaseSync;
  readonly databasesDir: string;
  readonly runId: string;
  readonly targetDirName: string;
  readonly confirm: boolean;
}): { readonly restoredPath: string; readonly backupPath: string } {
  if (options.confirm !== true) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      'restoreBackupToNewDirectory requires confirm: true',
    );
  }
  if (
    typeof options.targetDirName !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(options.targetDirName) ||
    options.targetDirName.includes('..')
  ) {
    throw new PlatformError('VALIDATION_FAILED', 'invalid targetDirName');
  }

  const row = options.control
    .prepare(`SELECT backup_path FROM migration_runs WHERE id = ?`)
    .get(options.runId) as { backup_path: string | null } | undefined;
  if (!row?.backup_path) {
    throw new PlatformError('NOT_FOUND', 'migration backup path not found');
  }
  if (!existsSync(row.backup_path)) {
    throw new PlatformError('NOT_FOUND', 'migration backup file is missing');
  }

  const targetDir = join(options.databasesDir, options.targetDirName);
  if (existsSync(targetDir)) {
    const entries = readdirSync(targetDir);
    if (entries.length > 0 || statSync(targetDir).isFile()) {
      throw new PlatformError(
        'CONFLICT',
        'refusing to restore onto a non-empty existing directory (never overwrites live data)',
      );
    }
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const destFile = join(targetDir, `restored-${basename(row.backup_path)}`);
  if (existsSync(destFile)) {
    throw new PlatformError('CONFLICT', 'restore destination file already exists');
  }

  // Copy via staging rename
  const staging = `${destFile}.${randomBytes(6).toString('hex')}.tmp`;
  copyFileSync(row.backup_path, staging);
  try {
    chmodSync(staging, 0o600);
  } catch {
    /* best-effort */
  }
  renameSync(staging, destFile);

  // Ensure we did not touch any live logical DB filenames
  return { restoredPath: destFile, backupPath: row.backup_path };
}

export async function retireGeneration(options: {
  readonly control: DatabaseSync;
  readonly databases: BusinessDatabaseManager;
  readonly database: string;
  readonly schemaId: string;
  readonly generation: number;
  readonly isGenerationPinned?: IsGenerationPinned;
  readonly clock?: Clock;
}): Promise<{ readonly retired: boolean; readonly tablesDropped: readonly string[] }> {
  const logical = getLogicalDatabase(options.control, options.database);
  if (!logical) throw new PlatformError('NOT_FOUND', 'Unknown logical database');

  const active = getActiveDeployment(options.control, logical.id, options.schemaId);
  if (active && active.physicalGeneration === options.generation) {
    throw new PlatformError('CONFLICT', 'cannot retire the active generation');
  }

  const dep = options.control
    .prepare(
      `SELECT id, version, status FROM schema_deployments
       WHERE database_id = ? AND schema_id = ? AND physical_generation = ?`,
    )
    .get(logical.id, options.schemaId, options.generation) as
    { id: string; version: string; status: string } | undefined;
  if (!dep) {
    throw new PlatformError('NOT_FOUND', 'deployment for generation not found');
  }

  if (options.isGenerationPinned) {
    const pinned = await options.isGenerationPinned({
      databaseId: logical.id,
      databaseAlias: logical.alias,
      schemaId: options.schemaId,
      generation: options.generation,
    });
    if (pinned) {
      throw new PlatformError('CONFLICT', 'generation is pinned by a dependency');
    }
  }

  const pending = await options.databases.get(
    logical.alias,
    `SELECT count(*) AS n FROM _platform_outbox WHERE dispatched_at IS NULL`,
  );
  if (Number(pending?.['n'] ?? 0) > 0) {
    throw new PlatformError(
      'CONFLICT',
      'cannot retire generation while pending outbox work exists',
      { details: { reason: 'pending-outbox' } },
    );
  }

  const published = getSchemaVersion(options.control, options.schemaId, dep.version);
  if (!published) {
    throw new PlatformError('NOT_FOUND', 'schema version for generation missing');
  }

  const dropped: string[] = [];
  await options.databases.withWriteLock(logical.alias, (ops) => {
    const physical = derivePhysicalSchema(published.definition, options.generation);
    for (const table of Object.values(physical.tables).reverse()) {
      ops.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(table.table)}`);
      dropped.push(table.table);
    }
  });

  options.control
    .prepare(`UPDATE schema_deployments SET status = 'retired' WHERE id = ?`)
    .run(dep.id);

  return { retired: true, tablesDropped: dropped };
}

export function getMigrationRun(
  control: DatabaseSync,
  runId: string,
): MigrationRunReport | undefined {
  const row = control.prepare(`SELECT id FROM migration_runs WHERE id = ?`).get(runId);
  if (!row) return undefined;
  return loadRunReport(control, runId);
}

export type { SchemaDeployment };
