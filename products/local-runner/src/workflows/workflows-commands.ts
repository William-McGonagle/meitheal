/**
 * CLI: platform workflow list|run|test (+ approvals via admin).
 */

import { PlatformError, isJsonValue, type JsonValue } from '@meitheal/contracts';
import { resolveWorkspaceRoot, workspacePaths, readWorkspace } from '@meitheal/adapter-local';
import type { CommandDefinition, CommandContext, CommandResult } from '../cli/cli.js';
import { UsageError } from '../cli/cli.js';
import { adminCall } from '../runtime/admin-client.js';
import { waitForRunner } from '../runtime/control.js';

function workspaceOf(context: CommandContext) {
  const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
  return readWorkspace(root);
}

async function ensureRunner(context: CommandContext) {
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
  return { ws, paths };
}

function parseJsonFlag(raw: string | undefined, name: string): JsonValue {
  if (raw === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isJsonValue(parsed)) throw new Error('not json');
    return parsed;
  } catch {
    throw new UsageError(`${name} must be JSON`);
  }
}

export const workflowCommands: readonly CommandDefinition[] = [
  {
    path: ['workflow', 'list'],
    summary: 'List registered workflows',
    usage: 'platform workflow list [--json]',
    async run(context): Promise<CommandResult> {
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ workflows: unknown[] }>(
        paths,
        ws.file.workspaceId,
        'GET',
        '/_admin/workflows',
      );
      return {
        data,
        text:
          (data.workflows ?? [])
            .map((w) => {
              const row = w as { id: string; version: string; appId: string };
              return `${row.id}@${row.version} (${row.appId})`;
            })
            .join('\n') || 'No workflows',
      };
    },
  },
  {
    path: ['workflow', 'run'],
    summary: 'Start a registered workflow run',
    usage:
      'platform workflow run <id>@<version> --app <appId> --as <userId> [--input <json>] [--dedupe <key>] [--json]',
    options: {
      app: { type: 'string' },
      as: { type: 'string' },
      input: { type: 'string' },
      dedupe: { type: 'string' },
    },
    async run(context): Promise<CommandResult> {
      const spec = context.positionals[0];
      if (!spec || !spec.includes('@')) throw new UsageError('workflow id@version required');
      const at = spec.lastIndexOf('@');
      const workflowId = spec.slice(0, at);
      const version = spec.slice(at + 1);
      const appId = context.values['app'];
      const actorUserId = context.values['as'];
      if (typeof appId !== 'string' || typeof actorUserId !== 'string') {
        throw new UsageError('--app and --as are required');
      }
      const { ws, paths } = await ensureRunner(context);
      const input = parseJsonFlag(
        typeof context.values['input'] === 'string' ? context.values['input'] : undefined,
        '--input',
      );
      const data = await adminCall<{ runId: string; status: string }>(
        paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/workflows/run',
        {
          workflowId,
          version,
          appId,
          actorUserId,
          input,
          ...(typeof context.values['dedupe'] === 'string'
            ? { dedupeKey: context.values['dedupe'] }
            : {}),
        },
      );
      return { data, text: `Started ${data.runId} (${data.status})` };
    },
  },
  {
    path: ['workflow', 'test'],
    summary: 'Register IR then start a test run (does not require a prior release pin)',
    usage:
      'platform workflow test --app <appId> --ir <json> --as <userId> [--input <json>] [--json]',
    options: {
      app: { type: 'string' },
      ir: { type: 'string' },
      as: { type: 'string' },
      input: { type: 'string' },
    },
    async run(context): Promise<CommandResult> {
      const appId = context.values['app'];
      const irRaw = context.values['ir'];
      const actorUserId = context.values['as'];
      if (
        typeof appId !== 'string' ||
        typeof irRaw !== 'string' ||
        typeof actorUserId !== 'string'
      ) {
        throw new UsageError('--app, --ir, and --as are required');
      }
      const ir = parseJsonFlag(irRaw, '--ir');
      const { ws, paths } = await ensureRunner(context);
      const registered = await adminCall<{ workflowId: string; version: string }>(
        paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/workflows/register',
        { appId, ir },
      );
      const input = parseJsonFlag(
        typeof context.values['input'] === 'string' ? context.values['input'] : undefined,
        '--input',
      );
      const data = await adminCall<{ runId: string; status: string }>(
        paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/workflows/run',
        {
          workflowId: registered.workflowId,
          version: registered.version,
          appId,
          actorUserId,
          input,
        },
      );
      return {
        data: { ...registered, ...data },
        text: `Test run ${data.runId} (${data.status}) for ${registered.workflowId}@${registered.version}`,
      };
    },
  },
  {
    path: ['workflow', 'runs'],
    summary: 'List workflow runs',
    usage: 'platform workflow runs [--json]',
    async run(context): Promise<CommandResult> {
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ runs: unknown[] }>(
        paths,
        ws.file.workspaceId,
        'GET',
        '/_admin/workflows/runs',
      );
      return {
        data,
        text:
          (data.runs ?? [])
            .map((r) => {
              const row = r as { id: string; status: string; workflowId: string };
              return `${row.id} ${row.status} ${row.workflowId}`;
            })
            .join('\n') || 'No runs',
      };
    },
  },
  {
    path: ['workflow', 'approvals'],
    summary: 'List pending workflow approvals',
    usage: 'platform workflow approvals [--json]',
    async run(context): Promise<CommandResult> {
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ approvals: unknown[] }>(
        paths,
        ws.file.workspaceId,
        'GET',
        '/_admin/workflows/approvals',
      );
      return {
        data,
        text:
          (data.approvals ?? [])
            .map((a) => {
              const row = a as { id: string; runId: string; stepId: string };
              return `${row.id} run=${row.runId} step=${row.stepId}`;
            })
            .join('\n') || 'No pending approvals',
      };
    },
  },
  {
    path: ['workflow', 'decide'],
    summary: 'Approve or deny a pending workflow approval',
    usage:
      'platform workflow decide <approval-id> --decision approved|denied --as <userId> [--json]',
    options: {
      decision: { type: 'string' },
      as: { type: 'string' },
      comment: { type: 'string' },
    },
    async run(context): Promise<CommandResult> {
      const id = context.positionals[0];
      const decision = context.values['decision'];
      const actorUserId = context.values['as'];
      if (!id) throw new UsageError('approval id required');
      if (decision !== 'approved' && decision !== 'denied') {
        throw new UsageError('--decision must be approved or denied');
      }
      if (typeof actorUserId !== 'string') throw new UsageError('--as is required');
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ runId: string; status: string }>(
        paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/workflows/approvals/decide',
        {
          id,
          decision,
          actorUserId,
          ...(typeof context.values['comment'] === 'string'
            ? { comment: context.values['comment'] }
            : {}),
        },
      );
      return { data, text: `Decision applied; run ${data.runId} is ${data.status}` };
    },
  },
];
