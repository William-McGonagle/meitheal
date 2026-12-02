import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  PlatformError,
  compareVersions,
  isValidVersion,
  parseVersion,
  type Digest,
} from '@meitheal/contracts';
import {
  diffSchemas,
  schemaDigest,
  schemaIrSchema,
  validateSchemaIR,
  type SchemaDiff,
  type SchemaIR,
  type SemverBump,
} from '@meitheal/schema';
import type { BusinessDatabaseManager } from './business-db.js';
import { compileSchemaDdl } from './ddl.js';
import { derivePhysicalSchema } from './physical-derive.js';
import { getLogicalDatabase } from './databases.js';
import type { Clock } from './identity.js';
import { quoteIdentifier } from './sql-guard.js';

const systemClock: Clock = { now: () => new Date() };
const iso = (d: Date): string => d.toISOString();

export interface SchemaDependency {
  readonly schemaId: string;
  readonly version: string;
}

export interface PublishedSchemaVersion {
  readonly schemaId: string;
  readonly version: string;
  readonly digest: Digest;
  readonly definition: SchemaIR;
  readonly dependencies: readonly SchemaDependency[];
  readonly status: 'draft' | 'published';
  readonly createdAt: string;
  readonly createdBy: string;
}

export type DeploymentStatus = 'active' | 'superseded' | 'forensic' | 'retired';

export interface SchemaDeployment {
  readonly id: string;
  readonly databaseId: string;
  readonly schemaId: string;
  readonly version: string;
  readonly physicalGeneration: number;
  readonly fingerprint: string;
  readonly appliedMigrationIds: readonly string[];
  readonly deployedAt: string;
  readonly status: DeploymentStatus;
}

export interface PublishSchemaOptions {
  readonly dependencies?: readonly SchemaDependency[];
  readonly clock?: Clock;
  readonly createdBy: string;
}

export interface DeploySchemaOptions {
  readonly databaseAlias: string;
  readonly schemaId: string;
  readonly version: string;
  readonly clock?: Clock;
}

export interface DeploymentPlan {
  readonly databaseAlias: string;
  readonly schemaId: string;
  readonly version: string;
  readonly generation: number;
  readonly digest: Digest;
  readonly statements: readonly string[];
  readonly fingerprint: string;
}

function bumpRank(bump: SemverBump): number {
  switch (bump) {
    case 'none':
      return 0;
    case 'patch':
      return 1;
    case 'minor':
      return 2;
    case 'major':
      return 3;
  }
}

/** Classify the semver distance from `from` → `to` (must be forward). */
export function semverDistance(from: string, to: string): SemverBump {
  const a = parseVersion(from);
  const b = parseVersion(to);
  if (compareVersions(to, from) < 0) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `schema version ${to} is not greater than latest published ${from}`,
    );
  }
  if (b.major !== a.major) return 'major';
  if (b.minor !== a.minor) return 'minor';
  if (b.patch !== a.patch) return 'patch';
  return 'none';
}

export function assertSemverSatisfiesDiff(
  fromVersion: string,
  toVersion: string,
  suggestedBump: SemverBump,
): void {
  if (suggestedBump === 'none') {
    // Identical IR under a new version number still needs at least a patch bump.
    if (semverDistance(fromVersion, toVersion) === 'none') {
      throw new PlatformError(
        'VALIDATION_FAILED',
        `version ${toVersion} must increase when publishing (latest is ${fromVersion})`,
      );
    }
    return;
  }
  const actual = semverDistance(fromVersion, toVersion);
  if (bumpRank(actual) < bumpRank(suggestedBump)) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `publishing requires at least a ${suggestedBump} bump from ${fromVersion} (got ${toVersion}; diff suggests ${suggestedBump})`,
      { details: { fromVersion, toVersion, suggestedBump, actualBump: actual } },
    );
  }
}

/** Fingerprint = sha256 over ordered DDL statements (newline-separated) + definition digest. */
export function deploymentFingerprint(statements: readonly string[], digest: string): string {
  const h = createHash('sha256');
  for (const stmt of statements) {
    h.update(stmt, 'utf8');
    h.update('\n', 'utf8');
  }
  h.update(digest, 'utf8');
  return `sha256:${h.digest('hex')}`;
}

function parseIr(json: string): SchemaIR {
  const raw: unknown = JSON.parse(json);
  const parsed = schemaIrSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PlatformError('INTERNAL', 'Stored schema definition failed IR parse', {
      details: { issues: parsed.error.issues.length },
    });
  }
  return parsed.data;
}

function rowToVersion(row: {
  schema_id: string;
  version: string;
  definition_digest: string;
  definition_json: string;
  dependencies_json: string;
  status: string;
  created_at: string;
  created_by: string;
}): PublishedSchemaVersion {
  const depsUnknown: unknown = JSON.parse(row.dependencies_json);
  const dependencies: SchemaDependency[] = Array.isArray(depsUnknown)
    ? depsUnknown.map((d) => {
        const obj = d as { schemaId?: unknown; version?: unknown };
        return {
          schemaId: String(obj.schemaId ?? ''),
          version: String(obj.version ?? ''),
        };
      })
    : [];
  return {
    schemaId: row.schema_id,
    version: row.version,
    digest: row.definition_digest as Digest,
    definition: parseIr(row.definition_json),
    dependencies,
    status: row.status as 'draft' | 'published',
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

function latestPublishedVersion(
  db: DatabaseSync,
  schemaId: string,
): PublishedSchemaVersion | undefined {
  const rows = db
    .prepare(
      `SELECT schema_id, version, definition_digest, definition_json, dependencies_json,
              status, created_at, created_by
       FROM schema_versions
       WHERE schema_id = ? AND status = 'published'`,
    )
    .all(schemaId) as Array<{
    schema_id: string;
    version: string;
    definition_digest: string;
    definition_json: string;
    dependencies_json: string;
    status: string;
    created_at: string;
    created_by: string;
  }>;
  if (rows.length === 0) return undefined;
  rows.sort((a, b) => compareVersions(b.version, a.version));
  return rowToVersion(rows[0]!);
}

/**
 * Validate + publish an immutable schema version into the control database.
 * Re-publishing the same schema id+version with the same digest is idempotent;
 * a different digest is CONFLICT. Semver must satisfy the diff-derived minimum bump
 * vs the latest published version of the same schema id.
 */
export async function publishSchemaVersion(
  db: DatabaseSync,
  ir: SchemaIR,
  options: PublishSchemaOptions,
): Promise<PublishedSchemaVersion> {
  if (!isValidVersion(ir.version)) {
    throw new PlatformError('VALIDATION_FAILED', `invalid schema version "${ir.version}"`);
  }
  const validation = validateSchemaIR(ir);
  if (!validation.ok) {
    throw new PlatformError('VALIDATION_FAILED', 'Schema IR failed validation', {
      details: {
        diagnostics: validation.diagnostics.filter((d) => d.severity === 'error'),
      },
    });
  }

  const digest = await schemaDigest(ir);
  const clock = options.clock ?? systemClock;
  const createdBy = options.createdBy;
  if (typeof createdBy !== 'string' || createdBy.length === 0) {
    throw new PlatformError('INVALID_REQUEST', 'createdBy is required');
  }
  const dependencies = options.dependencies ?? [];
  const depsJson = JSON.stringify(dependencies);
  const definitionJson = JSON.stringify(ir);
  const at = iso(clock.now());

  const existing = db
    .prepare(
      `SELECT schema_id, version, definition_digest, definition_json, dependencies_json,
              status, created_at, created_by
       FROM schema_versions WHERE schema_id = ? AND version = ?`,
    )
    .get(ir.id, ir.version) as
    | {
        schema_id: string;
        version: string;
        definition_digest: string;
        definition_json: string;
        dependencies_json: string;
        status: string;
        created_at: string;
        created_by: string;
      }
    | undefined;

  if (existing?.status === 'published') {
    if (existing.definition_digest === digest) {
      return rowToVersion(existing);
    }
    throw new PlatformError(
      'CONFLICT',
      `schema ${ir.id}@${ir.version} is already published with a different digest`,
      { details: { existingDigest: existing.definition_digest, digest } },
    );
  }

  const latest = latestPublishedVersion(db, ir.id);
  if (latest) {
    const diff = diffSchemas(latest.definition, ir);
    assertSemverSatisfiesDiff(latest.version, ir.version, diff.suggestedBump);
  }

  if (existing?.status === 'draft') {
    db.prepare(
      `UPDATE schema_versions
       SET definition_digest = ?, definition_json = ?, dependencies_json = ?,
           status = 'published', created_at = ?, created_by = ?
       WHERE schema_id = ? AND version = ? AND status = 'draft'`,
    ).run(digest, definitionJson, depsJson, at, createdBy, ir.id, ir.version);
  } else {
    db.prepare(
      `INSERT INTO schema_versions
         (schema_id, version, definition_digest, definition_json, dependencies_json, status, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, 'published', ?, ?)`,
    ).run(ir.id, ir.version, digest, definitionJson, depsJson, at, createdBy);
  }

  const row = db
    .prepare(
      `SELECT schema_id, version, definition_digest, definition_json, dependencies_json,
              status, created_at, created_by
       FROM schema_versions WHERE schema_id = ? AND version = ?`,
    )
    .get(ir.id, ir.version) as {
    schema_id: string;
    version: string;
    definition_digest: string;
    definition_json: string;
    dependencies_json: string;
    status: string;
    created_at: string;
    created_by: string;
  };
  return rowToVersion(row);
}

/** Save or update a draft (may change until published). */
export async function saveDraftSchema(
  db: DatabaseSync,
  ir: SchemaIR,
  options: PublishSchemaOptions,
): Promise<PublishedSchemaVersion> {
  if (!isValidVersion(ir.version)) {
    throw new PlatformError('VALIDATION_FAILED', `invalid schema version "${ir.version}"`);
  }
  const validation = validateSchemaIR(ir);
  if (!validation.ok) {
    throw new PlatformError('VALIDATION_FAILED', 'Schema IR failed validation', {
      details: {
        diagnostics: validation.diagnostics.filter((d) => d.severity === 'error'),
      },
    });
  }
  const digest = await schemaDigest(ir);
  const clock = options.clock ?? systemClock;
  const createdBy = options.createdBy;
  if (typeof createdBy !== 'string' || createdBy.length === 0) {
    throw new PlatformError('INVALID_REQUEST', 'createdBy is required');
  }
  const dependencies = options.dependencies ?? [];
  const depsJson = JSON.stringify(dependencies);
  const definitionJson = JSON.stringify(ir);
  const at = iso(clock.now());

  const existing = db
    .prepare(`SELECT status FROM schema_versions WHERE schema_id = ? AND version = ?`)
    .get(ir.id, ir.version) as { status: string } | undefined;

  if (existing?.status === 'published') {
    throw new PlatformError(
      'CONFLICT',
      `cannot overwrite published schema ${ir.id}@${ir.version} with a draft`,
    );
  }

  if (existing) {
    db.prepare(
      `UPDATE schema_versions
       SET definition_digest = ?, definition_json = ?, dependencies_json = ?,
           created_at = ?, created_by = ?
       WHERE schema_id = ? AND version = ? AND status = 'draft'`,
    ).run(digest, definitionJson, depsJson, at, createdBy, ir.id, ir.version);
  } else {
    db.prepare(
      `INSERT INTO schema_versions
         (schema_id, version, definition_digest, definition_json, dependencies_json, status, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)`,
    ).run(ir.id, ir.version, digest, definitionJson, depsJson, at, createdBy);
  }

  return getSchemaVersion(db, ir.id, ir.version)!;
}

export function listSchemas(db: DatabaseSync): readonly string[] {
  const rows = db
    .prepare(`SELECT DISTINCT schema_id FROM schema_versions ORDER BY schema_id`)
    .all() as Array<{ schema_id: string }>;
  return rows.map((r) => r.schema_id);
}

export function getSchemaVersion(
  db: DatabaseSync,
  schemaId: string,
  version: string,
): PublishedSchemaVersion | undefined {
  const row = db
    .prepare(
      `SELECT schema_id, version, definition_digest, definition_json, dependencies_json,
              status, created_at, created_by
       FROM schema_versions WHERE schema_id = ? AND version = ?`,
    )
    .get(schemaId, version) as
    | {
        schema_id: string;
        version: string;
        definition_digest: string;
        definition_json: string;
        dependencies_json: string;
        status: string;
        created_at: string;
        created_by: string;
      }
    | undefined;
  return row ? rowToVersion(row) : undefined;
}

export function listSchemaVersions(
  db: DatabaseSync,
  schemaId: string,
): readonly PublishedSchemaVersion[] {
  const rows = db
    .prepare(
      `SELECT schema_id, version, definition_digest, definition_json, dependencies_json,
              status, created_at, created_by
       FROM schema_versions WHERE schema_id = ?`,
    )
    .all(schemaId) as Array<{
    schema_id: string;
    version: string;
    definition_digest: string;
    definition_json: string;
    dependencies_json: string;
    status: string;
    created_at: string;
    created_by: string;
  }>;
  return rows.map(rowToVersion).sort((a, b) => compareVersions(a.version, b.version));
}

export function diffPublished(
  db: DatabaseSync,
  schemaId: string,
  fromVersion: string,
  toVersion: string,
): SchemaDiff {
  const from = getSchemaVersion(db, schemaId, fromVersion);
  const to = getSchemaVersion(db, schemaId, toVersion);
  if (!from || from.status !== 'published') {
    throw new PlatformError('NOT_FOUND', `published schema ${schemaId}@${fromVersion} not found`);
  }
  if (!to || to.status !== 'published') {
    throw new PlatformError('NOT_FOUND', `published schema ${schemaId}@${toVersion} not found`);
  }
  return diffSchemas(from.definition, to.definition);
}

function maxGeneration(db: DatabaseSync, databaseId: string, schemaId: string): number {
  const row = db
    .prepare(
      `SELECT MAX(physical_generation) AS m FROM schema_deployments
       WHERE database_id = ? AND schema_id = ?`,
    )
    .get(databaseId, schemaId) as { m: number | null } | undefined;
  return row?.m ?? 0;
}

function rowToDeployment(row: {
  id: string;
  database_id: string;
  schema_id: string;
  version: string;
  physical_generation: number | bigint;
  fingerprint: string;
  applied_migration_ids: string;
  deployed_at: string;
  status?: string;
}): SchemaDeployment {
  const applied: unknown = JSON.parse(row.applied_migration_ids);
  const status = (row.status ?? 'active') as DeploymentStatus;
  return {
    id: row.id,
    databaseId: row.database_id,
    schemaId: row.schema_id,
    version: row.version,
    physicalGeneration: Number(row.physical_generation),
    fingerprint: row.fingerprint,
    appliedMigrationIds: Array.isArray(applied) ? applied.map(String) : [],
    deployedAt: row.deployed_at,
    status,
  };
}

const DEPLOYMENT_SELECT = `SELECT id, database_id, schema_id, version, physical_generation, fingerprint,
              applied_migration_ids, deployed_at, status
       FROM schema_deployments`;

async function buildPlan(
  controlDb: DatabaseSync,
  options: DeploySchemaOptions,
): Promise<{
  plan: DeploymentPlan;
  logicalId: string;
  published: PublishedSchemaVersion;
}> {
  const logical = getLogicalDatabase(controlDb, options.databaseAlias);
  if (!logical) {
    throw new PlatformError('NOT_FOUND', `Unknown logical database "${options.databaseAlias}"`);
  }
  if (logical.status === 'retired') {
    throw new PlatformError('CONFLICT', 'Cannot deploy onto a retired database', {
      details: { alias: logical.alias, id: logical.id },
    });
  }
  const published = getSchemaVersion(controlDb, options.schemaId, options.version);
  if (!published || published.status !== 'published') {
    throw new PlatformError(
      'NOT_FOUND',
      `published schema ${options.schemaId}@${options.version} not found`,
    );
  }
  const generation = maxGeneration(controlDb, logical.id, options.schemaId) + 1;
  const compiled = compileSchemaDdl(published.definition, generation);
  const fingerprint = deploymentFingerprint(compiled.statements, published.digest);
  return {
    logicalId: logical.id,
    published,
    plan: {
      databaseAlias: logical.alias,
      schemaId: options.schemaId,
      version: options.version,
      generation,
      digest: published.digest,
      statements: compiled.statements,
      fingerprint,
    },
  };
}

/** Preview DDL for the next physical generation without executing it (migration plan). */
export async function planDeployment(
  controlDb: DatabaseSync,
  options: DeploySchemaOptions,
): Promise<DeploymentPlan> {
  const { plan } = await buildPlan(controlDb, options);
  return plan;
}

/**
 * Apply DDL for physical generation N+1 inside one business-DB transaction, then
 * record a schema_deployments row. Side-by-side with prior generations (no data copy).
 */
export async function deploySchema(
  manager: BusinessDatabaseManager,
  controlDb: DatabaseSync,
  options: DeploySchemaOptions,
): Promise<SchemaDeployment> {
  const clock = options.clock ?? systemClock;
  const { plan, logicalId, published } = await buildPlan(controlDb, options);

  await manager.transaction(
    options.databaseAlias,
    (tx) => {
      for (const stmt of plan.statements) {
        tx.run(stmt);
      }
    },
    { maxStatements: Math.max(plan.statements.length + 10, 100) },
  );

  const id = `dep_${randomBytes(16).toString('hex')}`;
  const at = iso(clock.now());
  try {
    controlDb.exec('BEGIN IMMEDIATE');
    try {
      controlDb
        .prepare(
          `UPDATE schema_deployments SET status = 'superseded'
           WHERE database_id = ? AND schema_id = ? AND status = 'active'`,
        )
        .run(logicalId, published.schemaId);
      controlDb
        .prepare(
          `INSERT INTO schema_deployments
             (id, database_id, schema_id, version, physical_generation, fingerprint, applied_migration_ids, deployed_at, status)
           VALUES (?, ?, ?, ?, ?, ?, '[]', ?, 'active')`,
        )
        .run(
          id,
          logicalId,
          published.schemaId,
          published.version,
          plan.generation,
          plan.fingerprint,
          at,
        );
      controlDb.exec('COMMIT');
    } catch (inner) {
      if (controlDb.isTransaction) controlDb.exec('ROLLBACK');
      throw inner;
    }
  } catch (error) {
    // The business DDL committed but the control-plane record failed. Remove the (still empty) new
    // generation so no orphan tables remain; if even that fails, say so explicitly for the operator.
    let compensated = true;
    try {
      const physical = derivePhysicalSchema(published.definition, plan.generation);
      const tables = Object.values(physical.tables)
        .map((t) => t.table)
        .reverse();
      await manager.transaction(
        options.databaseAlias,
        (tx) => {
          for (const table of tables) tx.run(`DROP TABLE IF EXISTS ${quoteIdentifier(table)}`);
        },
        { maxStatements: tables.length + 10 },
      );
    } catch {
      compensated = false;
    }
    throw new PlatformError('INTERNAL', 'DDL applied but failed to record deployment', {
      cause: error,
      details: { generation: plan.generation, schemaId: published.schemaId, compensated },
    });
  }

  return getDeployment(controlDb, id)!;
}

export function getDeployment(
  db: DatabaseSync,
  deploymentId: string,
): SchemaDeployment | undefined {
  const row = db.prepare(`${DEPLOYMENT_SELECT} WHERE id = ?`).get(deploymentId) as
    | {
        id: string;
        database_id: string;
        schema_id: string;
        version: string;
        physical_generation: number | bigint;
        fingerprint: string;
        applied_migration_ids: string;
        deployed_at: string;
        status: string;
      }
    | undefined;
  return row ? rowToDeployment(row) : undefined;
}

/** Active deployment = row with status='active' for database+schema (highest generation if multiple). */
export function getActiveDeployment(
  db: DatabaseSync,
  databaseAliasOrId: string,
  schemaId: string,
): SchemaDeployment | undefined {
  const logical = getLogicalDatabase(db, databaseAliasOrId);
  if (!logical) return undefined;
  const row = db
    .prepare(
      `${DEPLOYMENT_SELECT}
       WHERE database_id = ? AND schema_id = ? AND status = 'active'
       ORDER BY physical_generation DESC
       LIMIT 1`,
    )
    .get(logical.id, schemaId) as
    | {
        id: string;
        database_id: string;
        schema_id: string;
        version: string;
        physical_generation: number | bigint;
        fingerprint: string;
        applied_migration_ids: string;
        deployed_at: string;
        status: string;
      }
    | undefined;
  return row ? rowToDeployment(row) : undefined;
}

export function listDeployments(
  db: DatabaseSync,
  databaseAliasOrId: string,
  schemaId?: string,
): readonly SchemaDeployment[] {
  const logical = getLogicalDatabase(db, databaseAliasOrId);
  if (!logical) return [];
  const rows = (
    schemaId
      ? db
          .prepare(
            `${DEPLOYMENT_SELECT}
             WHERE database_id = ? AND schema_id = ?
             ORDER BY physical_generation`,
          )
          .all(logical.id, schemaId)
      : db
          .prepare(
            `${DEPLOYMENT_SELECT}
             WHERE database_id = ?
             ORDER BY schema_id, physical_generation`,
          )
          .all(logical.id)
  ) as Array<{
    id: string;
    database_id: string;
    schema_id: string;
    version: string;
    physical_generation: number | bigint;
    fingerprint: string;
    applied_migration_ids: string;
    deployed_at: string;
    status: string;
  }>;
  return rows.map(rowToDeployment);
}

export interface FingerprintVerification {
  readonly ok: boolean;
  readonly reasons: readonly string[];
}

/**
 * Recompute fingerprint from stored IR and verify physical tables/columns via PRAGMA table_info.
 */
export async function verifyDeploymentFingerprint(
  manager: BusinessDatabaseManager,
  controlDb: DatabaseSync,
  deploymentId: string,
): Promise<FingerprintVerification> {
  const deployment = getDeployment(controlDb, deploymentId);
  if (!deployment) {
    return { ok: false, reasons: [`deployment ${deploymentId} not found`] };
  }
  const published = getSchemaVersion(controlDb, deployment.schemaId, deployment.version);
  if (!published) {
    return { ok: false, reasons: ['schema version missing'] };
  }
  const compiled = compileSchemaDdl(published.definition, deployment.physicalGeneration);
  const expected = deploymentFingerprint(compiled.statements, published.digest);
  const reasons: string[] = [];
  if (expected !== deployment.fingerprint) {
    reasons.push(`fingerprint drift: stored ${deployment.fingerprint} !== recomputed ${expected}`);
  }

  const logical = getLogicalDatabase(controlDb, deployment.databaseId);
  if (!logical) {
    reasons.push('logical database missing');
    return { ok: false, reasons };
  }

  for (const table of compiled.physical.tables ? Object.values(compiled.physical.tables) : []) {
    const info = await manager.all(
      logical.alias,
      `PRAGMA table_info(${quoteIdentifier(table.table)})`,
    );
    if (info.length === 0) {
      reasons.push(`missing physical table ${table.table}`);
      continue;
    }
    const cols = new Set(info.map((r) => String(r['name'])));
    for (const fieldId of table.fieldOrder) {
      if (!cols.has(fieldId)) {
        reasons.push(`table ${table.table} missing column ${fieldId}`);
      }
    }
    if (!cols.has('_platform_rev')) {
      reasons.push(`table ${table.table} missing revision column`);
    }
  }

  return { ok: reasons.length === 0, reasons };
}
