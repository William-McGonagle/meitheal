import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { PlatformError } from '@meitheal/contracts';
import {
  getMigrationRun,
  planMigration,
  recoverMigrations,
  restoreBackupToNewDirectory,
  retireGeneration,
  rollbackMigration,
  runMigration,
  type BusinessDatabaseManager,
  type ColumnMapping,
  type MigrationRunReport,
  type MigrationTestHooks,
  type TableColumnMappings,
} from '@meitheal/adapter-sqlite';
import type { WorkspacePaths } from '@meitheal/adapter-local';
import type { AuthRoutes } from '../auth/auth-routes.js';
import type { DatabaseHealthTracker } from './database-health.js';
import { parse, readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';

/**
 * Data-migration administration (CLI only, behind the per-run admin key / ADR-0007).
 * `platform migration plan` remains the DDL preview under schema-routes; these routes
 * drive the expand/backfill/validate/activate engine from `@meitheal/adapter-sqlite`.
 */

export interface MigrationRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  manager: BusinessDatabaseManager;
  paths: WorkspacePaths;
  logger: Logger;
  health: DatabaseHealthTracker;
  /**
   * Test-only hooks from `startRunner({ testMode: true, migrationTestHooks })`.
   * Never accepted from request bodies — unreachable on production request paths.
   */
  testHooks?: MigrationTestHooks | undefined;
}

export interface MigrationRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

const MAX_MIGRATION_BODY_BYTES = 256 * 1024;
const id = z.string().min(1).max(128);
const version = z.string().min(1).max(64);
const alias = z.string().min(1).max(64);

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const columnMappingFrom = z.union([
  z.string().min(1).max(128),
  z.object({ constant: scalar }).strict(),
  z
    .object({
      map: z.string().min(1).max(128),
      cases: z
        .array(z.object({ from: scalar, to: scalar }).strict())
        .min(1)
        .max(256),
      default: scalar.optional(),
    })
    .strict(),
]);

const columnMapping = z
  .object({
    targetFieldId: z.string().min(1).max(128),
    from: columnMappingFrom,
  })
  .strict();

const tableMappings = z
  .object({
    tableId: z.string().min(1).max(128),
    columns: z.array(columnMapping).max(256),
  })
  .strict();

const planOrRunBody = z
  .object({
    database: alias,
    schemaId: id,
    toVersion: version,
    mappings: z.array(tableMappings).max(64).optional(),
    contract: z.boolean().optional(),
    batchSize: z.number().int().min(1).max(10_000).optional(),
  })
  .strict();

const rollbackBody = z
  .object({
    id: id,
    acknowledgeDataLoss: z.boolean().optional(),
  })
  .strict();

const restoreBody = z
  .object({
    id: id,
    directoryName: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
    confirm: z.literal(true),
  })
  .strict();

const retireBody = z
  .object({
    database: alias,
    schemaId: id,
    generation: z.number().int().min(1).max(1_000_000),
    confirm: z.literal(true),
  })
  .strict();

function listRuns(control: DatabaseSync): MigrationRunReport[] {
  const rows = control
    .prepare(`SELECT id FROM migration_runs ORDER BY created_at DESC LIMIT 200`)
    .all() as Array<{ id: string }>;
  const out: MigrationRunReport[] = [];
  for (const row of rows) {
    const report = getMigrationRun(control, row.id);
    if (report) out.push(report);
  }
  return out;
}

function asColumnFrom(from: z.infer<typeof columnMappingFrom>): ColumnMapping['from'] {
  if (typeof from === 'string') return from;
  if ('constant' in from) return { constant: from.constant };
  return {
    map: from.map,
    cases: from.cases.map((c) => ({ from: c.from, to: c.to })),
    ...(from.default !== undefined ? { default: from.default } : {}),
  };
}

function asMappings(
  input: z.infer<typeof planOrRunBody>['mappings'],
): readonly TableColumnMappings[] | undefined {
  if (input === undefined) return undefined;
  return input.map((t): TableColumnMappings => ({
    tableId: t.tableId,
    columns: t.columns.map((c): ColumnMapping => ({
      targetFieldId: c.targetFieldId,
      from: asColumnFrom(c.from),
    })),
  }));
}

function summarizeReport(report: MigrationRunReport) {
  return {
    id: report.runId,
    status: report.status,
    database: report.plan.databaseAlias,
    schemaId: report.plan.schemaId,
    fromVersion: report.plan.fromVersion,
    toVersion: report.plan.toVersion,
    sourceGeneration: report.plan.sourceGeneration,
    targetGeneration: report.plan.targetGeneration,
    completedSteps: report.completedSteps,
    currentStep: report.currentStep,
    backupPath: report.backupPath,
    targetDeploymentId: report.targetDeploymentId,
    lockHeldMs: report.lockHeldMs,
    error: report.error,
  };
}

export function createMigrationRoutes(options: MigrationRoutesOptions): MigrationRoutes {
  const { db, auth, manager, paths, logger, health } = options;
  const testHooks = options.testHooks;

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    auth.requireAdmin(req);
    const pathname = url.pathname;

    if (pathname === '/_admin/migrations' && req.method === 'GET') {
      send(res, 200, {
        ok: true,
        data: { runs: listRuns(db).map(summarizeReport) },
      });
      return true;
    }

    if (pathname === '/_admin/migrations/run' && req.method === 'GET') {
      const runId = url.searchParams.get('id');
      if (runId === null || runId.length === 0 || runId.length > 128) {
        throw new PlatformError('VALIDATION_FAILED', 'id query parameter is required');
      }
      const report = getMigrationRun(db, runId);
      if (!report) throw new PlatformError('NOT_FOUND', 'Unknown migration run');
      send(res, 200, { ok: true, data: { run: summarizeReport(report), plan: report.plan } });
      return true;
    }

    if (req.method !== 'POST') {
      res.setHeader('allow', 'GET, POST');
      throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
    }

    const body = async () => readJsonBody(req, MAX_MIGRATION_BODY_BYTES);

    switch (pathname) {
      case '/_admin/migrations/plan': {
        const input = parse(planOrRunBody, await body());
        const mappings = asMappings(input.mappings);
        const plan = await planMigration({
          control: db,
          databases: manager,
          database: input.database,
          schemaId: input.schemaId,
          toVersion: input.toVersion,
          ...(mappings !== undefined ? { mappings } : {}),
        });
        send(res, 200, { ok: true, data: { plan } });
        return true;
      }
      case '/_admin/migrations/run': {
        const input = parse(planOrRunBody, await body());
        const mappings = asMappings(input.mappings);
        const { plan, report } = await runMigration({
          control: db,
          databases: manager,
          database: input.database,
          schemaId: input.schemaId,
          toVersion: input.toVersion,
          ...(mappings !== undefined ? { mappings } : {}),
          ...(input.contract !== undefined ? { contract: input.contract } : {}),
          ...(input.batchSize !== undefined ? { batchSize: input.batchSize } : {}),
          ...(testHooks !== undefined ? { testHooks } : {}),
        });
        if (report?.status === 'completed') {
          health.clear(input.database);
        }
        logger.log('info', 'migration.run', {
          runId: report?.runId ?? null,
          database: input.database,
          schemaId: input.schemaId,
          toVersion: input.toVersion,
          status: report?.status ?? null,
        });
        send(res, report?.status === 'completed' ? 201 : 200, {
          ok: true,
          data: {
            plan,
            run: report ? summarizeReport(report) : null,
          },
        });
        return true;
      }
      case '/_admin/migrations/recover': {
        const recovered = await recoverMigrations({
          control: db,
          databases: manager,
          ...(testHooks !== undefined ? { testHooks } : {}),
        });
        for (const report of recovered) {
          if (report.status === 'completed' || report.status === 'rolled_back') {
            health.clear(report.plan.databaseAlias);
          } else {
            health.markUnhealthy(report.plan.databaseAlias);
          }
          logger.log('info', 'migration.recovered', {
            runId: report.runId,
            database: report.plan.databaseAlias,
            status: report.status,
            currentStep: report.currentStep,
          });
        }
        send(res, 200, {
          ok: true,
          data: { runs: recovered.map(summarizeReport) },
        });
        return true;
      }
      case '/_admin/migrations/rollback': {
        const input = parse(rollbackBody, await body());
        const report = await rollbackMigration({
          control: db,
          databases: manager,
          runId: input.id,
          ...(input.acknowledgeDataLoss !== undefined
            ? { acknowledgeDataLoss: input.acknowledgeDataLoss }
            : {}),
        });
        health.clear(report.plan.databaseAlias);
        logger.log('info', 'migration.rollback', {
          runId: report.runId,
          database: report.plan.databaseAlias,
          status: report.status,
        });
        send(res, 200, { ok: true, data: { run: summarizeReport(report) } });
        return true;
      }
      case '/_admin/migrations/restore': {
        const input = parse(restoreBody, await body());
        const result = restoreBackupToNewDirectory({
          control: db,
          databasesDir: paths.databasesDir,
          runId: input.id,
          targetDirName: input.directoryName,
          confirm: true,
        });
        logger.log('info', 'migration.restore', {
          runId: input.id,
          directoryName: input.directoryName,
          restoredPath: result.restoredPath,
        });
        send(res, 201, { ok: true, data: { restore: result } });
        return true;
      }
      case '/_admin/migrations/retire': {
        const input = parse(retireBody, await body());
        const result = await retireGeneration({
          control: db,
          databases: manager,
          database: input.database,
          schemaId: input.schemaId,
          generation: input.generation,
        });
        logger.log('info', 'migration.retire', {
          database: input.database,
          schemaId: input.schemaId,
          generation: input.generation,
          tablesDropped: result.tablesDropped.length,
        });
        send(res, 200, { ok: true, data: { retire: result } });
        return true;
      }
      default:
        return false;
    }
  }

  return {
    async handle(req, res, url) {
      if (!url.pathname.startsWith('/_admin/migrations')) return false;
      try {
        return await route(req, res, url);
      } catch (error) {
        if (res.headersSent) return true;
        if (error instanceof PlatformError) {
          sendError(res, error);
          return true;
        }
        logger.log('error', 'http.unhandled', { message: (error as Error).message });
        sendError(res, new PlatformError('INTERNAL', 'Internal error'));
        return true;
      }
    },
  };
}

/**
 * Resume interrupted migration journals before the runner accepts traffic.
 * Failures mark the affected database unhealthy and never abort startup.
 */
export async function recoverMigrationsAtStartup(options: {
  db: DatabaseSync;
  manager: BusinessDatabaseManager;
  logger: Logger;
  health: DatabaseHealthTracker;
  testHooks?: MigrationTestHooks | undefined;
}): Promise<readonly MigrationRunReport[]> {
  try {
    const recovered = await recoverMigrations({
      control: options.db,
      databases: options.manager,
      ...(options.testHooks !== undefined ? { testHooks: options.testHooks } : {}),
    });
    for (const report of recovered) {
      options.logger.log('info', 'migration.startup-recover', {
        runId: report.runId,
        database: report.plan.databaseAlias,
        schemaId: report.plan.schemaId,
        status: report.status,
        currentStep: report.currentStep,
        fromVersion: report.plan.fromVersion,
        toVersion: report.plan.toVersion,
      });
      if (report.status === 'completed' || report.status === 'rolled_back') {
        options.health.clear(report.plan.databaseAlias);
      } else {
        options.health.markUnhealthy(report.plan.databaseAlias);
      }
    }
    return recovered;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown';
    const code = error instanceof PlatformError ? error.code : 'INTERNAL';
    options.logger.log('error', 'migration.startup-recover-failed', { code, message });
    // Mark every still-open journal as unhealthy without crashing.
    const rows = options.db
      .prepare(`SELECT id FROM migration_runs WHERE status IN ('running', 'interrupted', 'failed')`)
      .all() as Array<{ id: string }>;
    for (const row of rows) {
      const report = getMigrationRun(options.db, row.id);
      if (report) options.health.markUnhealthy(report.plan.databaseAlias);
    }
    return [];
  }
}
