/**
 * CLI: `platform function list|call` (09.06).
 * Persona `--as` only when the runner is in testMode (same as other admin `--as` surfaces).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PlatformError, isJsonValue, type JsonValue } from '@meitheal/contracts';
import { createAppRegistry, openControlDb } from '@meitheal/adapter-sqlite';
import { resolveWorkspaceRoot, workspacePaths, readWorkspace } from '@meitheal/adapter-local';
import type { CommandDefinition, CommandContext, CommandResult } from '../cli/cli.js';
import { EXIT_FAILED, UsageError } from '../cli/cli.js';
import { createFunctionsRegistry } from './functions-registry.js';
import { adminCall } from '../runtime/admin-client.js';
import { waitForRunner } from '../runtime/control.js';

function workspaceOf(context: CommandContext) {
  const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
  return readWorkspace(root);
}

function parseInput(raw: string | undefined, cwd: string): JsonValue {
  if (raw === undefined) throw new UsageError('--input is required');
  let text = raw;
  if (raw.startsWith('@')) {
    const path = resolve(cwd, raw.slice(1));
    text = readFileSync(path, 'utf8');
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isJsonValue(parsed)) throw new Error('not json value');
    return parsed;
  } catch {
    throw new UsageError('--input must be JSON or @file containing JSON');
  }
}

function parseTarget(raw: string): { contractId: string; version?: string } {
  const at = raw.lastIndexOf('@');
  if (at > 0) {
    return { contractId: raw.slice(0, at), version: raw.slice(at + 1) };
  }
  return { contractId: raw };
}

async function invokeViaRunner(
  context: CommandContext,
  body: {
    contractId: string;
    version?: string;
    input: JsonValue;
    idempotencyKey?: string;
    as?: string;
  },
): Promise<CommandResult> {
  const ws = workspaceOf(context);
  const paths = workspacePaths(ws.paths.root);
  const ready = await waitForRunner(paths, ws.file.workspaceId, 1_500);
  if (!ready?.info.port) {
    throw new PlatformError(
      'CONFLICT',
      'No runner is active for this workspace. Start one with "platform start".',
      { details: { reason: 'runner-not-running' } },
    );
  }
  const data = await adminCall<{ output: JsonValue }>(
    paths,
    ws.file.workspaceId,
    'POST',
    '/_admin/functions/invoke',
    {
      contractId: body.contractId,
      ...(body.version !== undefined ? { version: body.version } : {}),
      input: body.input,
      ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
      ...(body.as !== undefined ? { as: body.as } : {}),
    },
    { timeoutMs: 60_000 },
  );
  return {
    data,
    text: JSON.stringify(data.output, null, 2),
  };
}

export const functionCommands: readonly CommandDefinition[] = [
  {
    path: ['function', 'list'],
    summary: 'List callable functions from the active release',
    usage: 'platform function list [--app <appId>] [--workspace <dir>] [--json]',
    options: { app: { type: 'string' } },
    run: (context) => {
      const ws = workspaceOf(context);
      const paths = workspacePaths(ws.paths.root);
      const { db } = openControlDb(paths.controlDb);
      try {
        const registry = createAppRegistry(db);
        const installRows = db
          .prepare(
            `SELECT app_id, version, id AS installation_id FROM installations WHERE status = 'active'`,
          )
          .all() as Array<{ app_id: string; version: string; installation_id: string }>;
        const installMap = new Map(
          installRows.map((r) => [`${r.app_id}@${r.version}`, r.installation_id]),
        );
        const functions = createFunctionsRegistry({
          registry,
          resolveInstallationId: (appId, version) => installMap.get(`${appId}@${version}`),
        });
        const appFilter = context.values['app'];
        const list = functions.list(
          typeof appFilter === 'string' ? { appId: appFilter } : undefined,
        );
        const rows = list.map((f) => ({
          contractId: f.contractId,
          version: f.version,
          appId: f.appId,
          effects: f.effects,
          idempotent: f.retry.idempotent,
        }));
        return {
          data: { functions: rows },
          text:
            rows.length === 0
              ? 'No functions in the active release.'
              : rows
                  .map(
                    (r) =>
                      `${r.contractId}@${r.version}  app=${r.appId}  effects=${r.effects.join(',')}  idempotent=${r.idempotent}`,
                  )
                  .join('\n'),
        };
      } finally {
        db.close();
      }
    },
  },
  {
    path: ['function', 'call'],
    summary: 'Invoke a function by contract id (requires a running runner)',
    usage:
      'platform function call <contractId>[@version] --input <json|@file> [--as <userId>] [--idempotency-key <k>] [--workspace <dir>] [--json]',
    options: {
      input: { type: 'string' },
      as: { type: 'string' },
      'idempotency-key': { type: 'string' },
    },
    run: async (context) => {
      if (context.positionals.length !== 1) {
        throw new UsageError('function call requires exactly one <contractId>[@version]');
      }
      const target = parseTarget(context.positionals[0]!);
      const input = parseInput(
        typeof context.values['input'] === 'string' ? context.values['input'] : undefined,
        context.io.cwd(),
      );
      const as = context.values['as'];
      const idem =
        typeof context.values['idempotency-key'] === 'string'
          ? context.values['idempotency-key']
          : undefined;
      return invokeViaRunner(context, {
        contractId: target.contractId,
        ...(target.version !== undefined ? { version: target.version } : {}),
        input,
        ...(idem !== undefined ? { idempotencyKey: idem } : {}),
        ...(typeof as === 'string' ? { as } : {}),
      });
    },
  },
  {
    path: ['function', 'logs'],
    summary: 'Show recent function log lines from a running runner',
    usage: 'platform function logs [--limit <n>] [--workspace <dir>] [--json]',
    options: { limit: { type: 'string' } },
    run: async (context) => {
      const ws = workspaceOf(context);
      const paths = workspacePaths(ws.paths.root);
      const limitRaw = context.values['limit'];
      const limit = typeof limitRaw === 'string' && /^\d+$/.test(limitRaw) ? Number(limitRaw) : 50;
      try {
        const data = await adminCall<{ logs: unknown[] }>(
          paths,
          ws.file.workspaceId,
          'GET',
          `/_admin/functions/logs?limit=${limit}`,
        );
        return {
          data,
          text:
            Array.isArray(data.logs) && data.logs.length > 0
              ? data.logs.map((l) => JSON.stringify(l)).join('\n')
              : 'No recent function logs.',
        };
      } catch (err) {
        if (err instanceof PlatformError && err.code === 'CONFLICT') {
          return { data: { logs: [] }, text: 'No runner is active.', exitCode: EXIT_FAILED };
        }
        throw err;
      }
    },
  },
];
