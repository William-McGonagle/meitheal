import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { PlatformError } from '@meitheal/contracts';
import { readWorkspace, resolveWorkspaceRoot } from '@meitheal/adapter-local';
import { adminCall } from '../runtime/admin-client.js';
import { UsageError, type CommandContext, type CommandDefinition } from '../cli/cli.js';

const MAX_DEFINITION_BYTES = 400 * 1024;

function workspaceOf(context: CommandContext) {
  return readWorkspace(
    resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() }),
  );
}

/** `id@1.2.3` → { schemaId, version }. The version is required for deploy/plan. */
function parseTarget(arg: string | undefined): { schemaId: string; version: string } {
  const at = arg?.lastIndexOf('@') ?? -1;
  if (arg === undefined || at <= 0 || at === arg.length - 1) {
    throw new UsageError('expected <schemaId>@<version>, e.g. crm.customers@1.0.0');
  }
  return { schemaId: arg.slice(0, at), version: arg.slice(at + 1) };
}

function requireDatabase(context: CommandContext): string {
  const database = context.values['database'];
  if (typeof database !== 'string') throw new UsageError('--database <alias> is required');
  return database;
}

interface Change {
  classification: string;
  code: string;
  preview: string;
}

export const schemaCommands: readonly CommandDefinition[] = [
  {
    path: ['schema', 'list'],
    summary: 'List published schemas and their versions',
    usage: 'platform schema list [--workspace <dir>] [--json]',
    run: async (context) => {
      const ws = workspaceOf(context);
      const { schemas } = await adminCall<{
        schemas: Array<{ schemaId: string; versions: Array<{ version: string; status: string }> }>;
      }>(ws.paths, ws.file.workspaceId, 'GET', '/_admin/schemas');
      return {
        data: { schemas },
        text:
          schemas.length === 0
            ? 'No schemas published.'
            : schemas
                .map((s) => `${s.schemaId}  ${s.versions.map((v) => v.version).join(', ')}`)
                .join('\n'),
      };
    },
  },
  {
    path: ['schema', 'show'],
    summary: 'Show a published schema (latest version unless <id>@<version> is given)',
    usage: 'platform schema show <schemaId>[@<version>] [--workspace <dir>] [--json]',
    run: async (context) => {
      const [arg, ...extra] = context.positionals;
      if (arg === undefined || extra.length > 0) {
        throw new UsageError('usage: platform schema show <schemaId>[@<version>]');
      }
      const at = arg.lastIndexOf('@');
      const target =
        at > 0 ? { schemaId: arg.slice(0, at), version: arg.slice(at + 1) } : { schemaId: arg };
      const ws = workspaceOf(context);
      const { schema } = await adminCall<{
        schema: {
          schemaId: string;
          version: string;
          digest: string;
          definition: {
            tables: Array<{
              id: string;
              name: string;
              fields: Array<{ id: string; name: string }>;
            }>;
          };
        };
      }>(ws.paths, ws.file.workspaceId, 'POST', '/_admin/schemas/show', target);
      const tables = schema.definition.tables
        .map(
          (t) =>
            `  ${t.name} (${t.id})\n${t.fields.map((f) => `    ${f.name} (${f.id})`).join('\n')}`,
        )
        .join('\n');
      return {
        data: { schema },
        text: `${schema.schemaId}@${schema.version}  ${schema.digest}\n${tables}`,
      };
    },
  },
  {
    path: ['schema', 'diff'],
    summary: 'Compare two published versions with stable-ID change classification',
    usage: 'platform schema diff <schemaId> <fromVersion> <toVersion> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [schemaId, from, to, ...extra] = context.positionals;
      if (schemaId === undefined || from === undefined || to === undefined || extra.length > 0) {
        throw new UsageError('usage: platform schema diff <schemaId> <fromVersion> <toVersion>');
      }
      const ws = workspaceOf(context);
      const { diff } = await adminCall<{ diff: { changes: Change[]; suggestedBump: string } }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/schemas/diff',
        { schemaId, from, to },
      );
      const lines = diff.changes.map((c) => `${c.classification.padEnd(13)} ${c.preview}`);
      return {
        data: { diff },
        text: [...lines, `Minimum version bump: ${diff.suggestedBump}`].join('\n'),
      };
    },
  },
  {
    path: ['schema', 'publish'],
    summary: 'Publish a schema version (canonical IR JSON file) as an immutable definition',
    usage: 'platform schema publish <file.json> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [file, ...extra] = context.positionals;
      if (file === undefined || extra.length > 0) {
        throw new UsageError('usage: platform schema publish <file.json>');
      }
      const path = resolve(context.io.cwd(), file);
      let text: string;
      try {
        if (statSync(path).size > MAX_DEFINITION_BYTES) {
          throw new PlatformError('VALIDATION_FAILED', 'Schema file is too large');
        }
        text = readFileSync(path, 'utf8');
      } catch (error) {
        if (error instanceof PlatformError) throw error;
        throw new PlatformError('NOT_FOUND', `Cannot read ${file}`);
      }
      let definition: unknown;
      try {
        definition = JSON.parse(text);
      } catch {
        throw new PlatformError('VALIDATION_FAILED', `${file} is not valid JSON`);
      }
      const ws = workspaceOf(context);
      const data = await adminCall<{ schemaId: string; version: string; digest: string }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/schemas/publish',
        { definition },
      );
      return {
        data,
        text: `Published ${data.schemaId}@${data.version} (${data.digest}). Published versions are immutable.`,
      };
    },
  },
  {
    path: ['migration', 'plan'],
    summary: 'Preview the DDL that deploying a schema version would run (nothing is executed)',
    usage:
      'platform migration plan <schemaId>@<version> --database <alias> [--workspace <dir>] [--json]',
    options: { database: { type: 'string' } },
    run: async (context) => {
      const target = parseTarget(context.positionals[0]);
      const ws = workspaceOf(context);
      const { plan } = await adminCall<{
        plan: { generation: number; statements: string[]; fingerprint: string };
      }>(ws.paths, ws.file.workspaceId, 'POST', '/_admin/schemas/plan', {
        ...target,
        database: requireDatabase(context),
      });
      return {
        data: { plan },
        text: [
          `Plan for ${context.positionals[0]}: physical generation ${plan.generation} (side by side, no data is copied)`,
          ...plan.statements.map((s) => `${s};`),
          `Fingerprint: ${plan.fingerprint}`,
        ].join('\n'),
      };
    },
  },
  {
    path: ['schema', 'deploy'],
    summary: 'Deploy a published schema version to a database as a new physical generation',
    usage:
      'platform schema deploy <schemaId>@<version> --database <alias> [--workspace <dir>] [--json]',
    options: { database: { type: 'string' } },
    run: async (context) => {
      const target = parseTarget(context.positionals[0]);
      const ws = workspaceOf(context);
      const { deployment } = await adminCall<{
        deployment: { id: string; physicalGeneration: number };
      }>(ws.paths, ws.file.workspaceId, 'POST', '/_admin/schemas/deploy', {
        ...target,
        database: requireDatabase(context),
      });
      return {
        data: { deployment },
        text: `Deployed ${context.positionals[0]} as generation ${deployment.physicalGeneration} (${deployment.id}).`,
      };
    },
  },
  {
    path: ['schema', 'verify'],
    summary: 'Check a deployment against its recorded fingerprint and the physical tables',
    usage: 'platform schema verify <deploymentId> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [deploymentId, ...extra] = context.positionals;
      if (deploymentId === undefined || extra.length > 0) {
        throw new UsageError('usage: platform schema verify <deploymentId>');
      }
      const ws = workspaceOf(context);
      const { verification } = await adminCall<{
        verification: { ok: boolean; reasons: string[] };
      }>(ws.paths, ws.file.workspaceId, 'POST', '/_admin/schemas/verify', { deploymentId });
      return {
        data: { verification },
        text: verification.ok ? 'OK: no drift.' : `DRIFT:\n${verification.reasons.join('\n')}`,
        ...(verification.ok ? {} : { exitCode: 1 }),
      };
    },
  },
];
