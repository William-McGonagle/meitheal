import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { PlatformError } from '@meitheal/contracts';
import { readWorkspace, resolveWorkspaceRoot } from '@meitheal/adapter-local';
import { adminCall } from '../runtime/admin-client.js';
import { UsageError, type CommandContext, type CommandDefinition } from '../cli/cli.js';

const MAX_MAPPINGS_BYTES = 200 * 1024;
const MIGRATION_TIMEOUT_MS = 110_000;

function workspaceOf(context: CommandContext) {
  return readWorkspace(
    resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() }),
  );
}

/** `id@1.2.3` → { schemaId, toVersion }. */
function parseTarget(arg: string | undefined): { schemaId: string; toVersion: string } {
  const at = arg?.lastIndexOf('@') ?? -1;
  if (arg === undefined || at <= 0 || at === arg.length - 1) {
    throw new UsageError('expected <schemaId>@<version>, e.g. crm.customers@2.0.0');
  }
  return { schemaId: arg.slice(0, at), toVersion: arg.slice(at + 1) };
}

function requireDatabase(context: CommandContext): string {
  const database = context.values['database'];
  if (typeof database !== 'string') throw new UsageError('--database <alias> is required');
  return database;
}

function readMappingsFile(context: CommandContext): unknown | undefined {
  const file = context.values['mappings'];
  if (file === undefined) return undefined;
  if (typeof file !== 'string') throw new UsageError('--mappings <file.json> expects a path');
  const path = resolve(context.io.cwd(), file);
  let text: string;
  try {
    if (statSync(path).size > MAX_MAPPINGS_BYTES) {
      throw new PlatformError('VALIDATION_FAILED', 'Mappings file is too large');
    }
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    throw new PlatformError('NOT_FOUND', `Cannot read ${file}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new PlatformError('VALIDATION_FAILED', `${file} is not valid JSON`);
  }
}

interface RunSummary {
  id: string;
  status: string;
  database: string;
  schemaId: string;
  fromVersion: string;
  toVersion: string;
  currentStep: string | null;
  completedSteps: string[];
  error: { code: string; message: string } | null;
}

function formatRun(r: RunSummary): string {
  const step = r.currentStep ? ` step=${r.currentStep}` : '';
  const err = r.error ? ` error=${r.error.code}` : '';
  return `${r.id}  ${r.status}${step}  ${r.database}  ${r.schemaId} ${r.fromVersion}→${r.toVersion}${err}`;
}

async function migrationAdmin<T>(
  context: CommandContext,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<T> {
  const ws = workspaceOf(context);
  return adminCall<T>(ws.paths, ws.file.workspaceId, method, path, body, {
    timeoutMs: MIGRATION_TIMEOUT_MS,
  });
}

/**
 * Data-migration CLI. Keeps existing `migration plan` (DDL preview in schema-commands)
 * and adds dry-run / run / status / list / recover / rollback / restore / retire.
 */
export const migrationCommands: readonly CommandDefinition[] = [
  {
    path: ['migration', 'dry-run'],
    summary:
      'Plan a data migration (expand/backfill/activate) without executing anything or writing a journal',
    usage:
      'platform migration dry-run <schemaId>@<version> --database <alias> [--mappings <file.json>] [--workspace <dir>] [--json]',
    options: { database: { type: 'string' }, mappings: { type: 'string' } },
    run: async (context) => {
      if (context.positionals.length !== 1) {
        throw new UsageError(
          'usage: platform migration dry-run <schemaId>@<version> --database <alias>',
        );
      }
      const target = parseTarget(context.positionals[0]);
      const mappings = readMappingsFile(context);
      const { plan } = await migrationAdmin<{
        plan: {
          fromVersion: string;
          toVersion: string;
          sourceGeneration: number;
          targetGeneration: number;
          tables: Array<{ tableId: string; estimatedRows: number }>;
          lockImpact: { strategy: string; estimatedDurationClass: string };
        };
      }>(context, 'POST', '/_admin/migrations/plan', {
        database: requireDatabase(context),
        schemaId: target.schemaId,
        toVersion: target.toVersion,
        ...(mappings !== undefined ? { mappings } : {}),
      });
      return {
        data: { plan },
        text: [
          `Data migration plan ${target.schemaId} ${plan.fromVersion}→${plan.toVersion}`,
          `  generations ${plan.sourceGeneration}→${plan.targetGeneration}`,
          `  tables: ${plan.tables.map((t) => `${t.tableId}(~${t.estimatedRows})`).join(', ') || '(none)'}`,
          `  lock: ${plan.lockImpact.strategy} (${plan.lockImpact.estimatedDurationClass})`,
          'Nothing was executed.',
        ].join('\n'),
      };
    },
  },
  {
    path: ['migration', 'run'],
    summary: 'Execute a data migration to a published schema version',
    usage:
      'platform migration run <schemaId>@<version> --database <alias> [--mappings <file.json>] [--contract] [--batch-size <n>] [--workspace <dir>] [--json]',
    options: {
      database: { type: 'string' },
      mappings: { type: 'string' },
      contract: { type: 'boolean', default: false },
      'batch-size': { type: 'string' },
    },
    run: async (context) => {
      if (context.positionals.length !== 1) {
        throw new UsageError(
          'usage: platform migration run <schemaId>@<version> --database <alias>',
        );
      }
      const target = parseTarget(context.positionals[0]);
      const mappings = readMappingsFile(context);
      const batchRaw = context.values['batch-size'];
      let batchSize: number | undefined;
      if (batchRaw !== undefined) {
        if (typeof batchRaw !== 'string') throw new UsageError('--batch-size <n> expects a number');
        batchSize = Number(batchRaw);
        if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10_000) {
          throw new UsageError('--batch-size must be an integer from 1 to 10000');
        }
      }
      const data = await migrationAdmin<{
        plan: { fromVersion: string; toVersion: string; targetGeneration: number };
        run: RunSummary | null;
      }>(context, 'POST', '/_admin/migrations/run', {
        database: requireDatabase(context),
        schemaId: target.schemaId,
        toVersion: target.toVersion,
        ...(mappings !== undefined ? { mappings } : {}),
        ...(context.values['contract'] === true ? { contract: true } : {}),
        ...(batchSize !== undefined ? { batchSize } : {}),
      });
      const run = data.run;
      return {
        data,
        text: run
          ? `Migration ${run.id} ${run.status}: ${data.plan.fromVersion}→${data.plan.toVersion} (generation ${data.plan.targetGeneration}).`
          : `Migration planned but no run report returned.`,
        ...(run && run.status !== 'completed' ? { exitCode: 1 } : {}),
      };
    },
  },
  {
    path: ['migration', 'list'],
    summary: 'List recorded data migration runs',
    usage: 'platform migration list [--workspace <dir>] [--json]',
    run: async (context) => {
      const { runs } = await migrationAdmin<{ runs: RunSummary[] }>(
        context,
        'GET',
        '/_admin/migrations',
      );
      return {
        data: { runs },
        text: runs.length === 0 ? 'No migration runs.' : runs.map(formatRun).join('\n'),
      };
    },
  },
  {
    path: ['migration', 'status'],
    summary: 'Show one data migration run',
    usage: 'platform migration status <runId> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [runId, ...extra] = context.positionals;
      if (runId === undefined || extra.length > 0) {
        throw new UsageError('usage: platform migration status <runId>');
      }
      const { run, plan } = await migrationAdmin<{ run: RunSummary; plan: unknown }>(
        context,
        'GET',
        `/_admin/migrations/run?id=${encodeURIComponent(runId)}`,
      );
      return {
        data: { run, plan },
        text: formatRun(run),
      };
    },
  },
  {
    path: ['migration', 'recover'],
    summary: 'Resume interrupted or failed data migration journals',
    usage: 'platform migration recover [--workspace <dir>] [--json]',
    run: async (context) => {
      const { runs } = await migrationAdmin<{ runs: RunSummary[] }>(
        context,
        'POST',
        '/_admin/migrations/recover',
        {},
      );
      return {
        data: { runs },
        text:
          runs.length === 0
            ? 'No interrupted migrations to recover.'
            : runs.map(formatRun).join('\n'),
        ...(runs.some((r) => r.status !== 'completed' && r.status !== 'rolled_back')
          ? { exitCode: 1 }
          : {}),
      };
    },
  },
  {
    path: ['migration', 'rollback'],
    summary: 'Switch the active binding back to the prior generation (keeps forensic tables)',
    usage:
      'platform migration rollback <runId> [--acknowledge-data-loss] [--workspace <dir>] [--json]',
    options: { 'acknowledge-data-loss': { type: 'boolean', default: false } },
    run: async (context) => {
      const [runId, ...extra] = context.positionals;
      if (runId === undefined || extra.length > 0) {
        throw new UsageError(
          'usage: platform migration rollback <runId> [--acknowledge-data-loss]',
        );
      }
      const { run } = await migrationAdmin<{ run: RunSummary }>(
        context,
        'POST',
        '/_admin/migrations/rollback',
        {
          id: runId,
          ...(context.values['acknowledge-data-loss'] === true
            ? { acknowledgeDataLoss: true }
            : {}),
        },
      );
      return {
        data: { run },
        text: `Rolled back ${run.id} to ${run.fromVersion} (${run.status}).`,
      };
    },
  },
  {
    path: ['migration', 'restore'],
    summary:
      'Copy the pre-migration backup into a NEW directory under databases/ (never overwrites live)',
    usage:
      'platform migration restore <runId> --directory-name <name> --confirm [--workspace <dir>] [--json]',
    options: {
      'directory-name': { type: 'string' },
      confirm: { type: 'boolean', default: false },
    },
    run: async (context) => {
      const [runId, ...extra] = context.positionals;
      const directoryName = context.values['directory-name'];
      if (runId === undefined || extra.length > 0 || typeof directoryName !== 'string') {
        throw new UsageError(
          'usage: platform migration restore <runId> --directory-name <name> --confirm',
        );
      }
      if (context.values['confirm'] !== true) {
        throw new UsageError('--confirm is required to restore a migration backup');
      }
      const { restore } = await migrationAdmin<{
        restore: { restoredPath: string; backupPath: string };
      }>(context, 'POST', '/_admin/migrations/restore', {
        id: runId,
        directoryName,
        confirm: true,
      });
      return {
        data: { restore },
        text: `Restored backup to ${restore.restoredPath} (live database untouched).`,
      };
    },
  },
  {
    path: ['migration', 'retire'],
    summary: 'Drop a non-active physical generation after confirming it is unused',
    usage:
      'platform migration retire <schemaId> --database <alias> --generation <n> --confirm [--workspace <dir>] [--json]',
    options: {
      database: { type: 'string' },
      generation: { type: 'string' },
      confirm: { type: 'boolean', default: false },
    },
    run: async (context) => {
      const [schemaId, ...extra] = context.positionals;
      const generationRaw = context.values['generation'];
      if (schemaId === undefined || extra.length > 0 || typeof generationRaw !== 'string') {
        throw new UsageError(
          'usage: platform migration retire <schemaId> --database <alias> --generation <n> --confirm',
        );
      }
      if (context.values['confirm'] !== true) {
        throw new UsageError('--confirm is required to retire a generation');
      }
      const generation = Number(generationRaw);
      if (!Number.isInteger(generation) || generation < 1) {
        throw new UsageError('--generation must be a positive integer');
      }
      const { retire } = await migrationAdmin<{
        retire: { retired: boolean; tablesDropped: string[] };
      }>(context, 'POST', '/_admin/migrations/retire', {
        database: requireDatabase(context),
        schemaId,
        generation,
        confirm: true,
      });
      return {
        data: { retire },
        text: retire.retired
          ? `Retired generation ${generation} (dropped ${retire.tablesDropped.length} table(s)).`
          : `Generation ${generation} was not retired.`,
      };
    },
  },
];
