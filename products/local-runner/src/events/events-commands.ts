/**
 * CLI: platform event|job|schedule … (Phase 12 admin channel).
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

export const eventCommands: readonly CommandDefinition[] = [
  {
    path: ['event', 'list'],
    summary: 'List versioned event contracts from the active release',
    usage: 'platform event list [--json]',
    async run(context): Promise<CommandResult> {
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ events: unknown[] }>(
        paths,
        ws.file.workspaceId,
        'GET',
        '/_admin/events',
      );
      return {
        data,
        text:
          (data.events ?? [])
            .map((e) => {
              const row = e as { eventType: string; version: string; producerAppId: string };
              return `${row.eventType}@${row.version} (producer ${row.producerAppId})`;
            })
            .join('\n') || 'No event contracts',
      };
    },
  },
  {
    path: ['event', 'publish-test'],
    summary: 'Publish a test event to active subscribers',
    usage: 'platform event publish-test <type> --payload <json> [--version <ver>] [--json]',
    options: {
      payload: { type: 'string' },
      version: { type: 'string' },
    },
    async run(context): Promise<CommandResult> {
      const type = context.positionals[0];
      if (!type) throw new UsageError('event type required');
      const { ws, paths } = await ensureRunner(context);
      const payload = parseJsonFlag(
        typeof context.values['payload'] === 'string' ? context.values['payload'] : undefined,
        '--payload',
      );
      const version =
        typeof context.values['version'] === 'string' ? context.values['version'] : undefined;
      const data = await adminCall<{ eventId: string }>(
        paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/events/publish-test',
        { eventType: type, payload, ...(version !== undefined ? { version } : {}) },
      );
      return { data, text: `Published test event ${data.eventId}` };
    },
  },
  {
    path: ['event', 'deliveries'],
    summary: 'List event deliveries',
    usage: 'platform event deliveries [--status <status>] [--json]',
    options: { status: { type: 'string' } },
    async run(context): Promise<CommandResult> {
      const { ws, paths } = await ensureRunner(context);
      const status =
        typeof context.values['status'] === 'string' ? context.values['status'] : undefined;
      const q = status ? `?status=${encodeURIComponent(status)}` : '';
      const data = await adminCall<{ deliveries: unknown[] }>(
        paths,
        ws.file.workspaceId,
        'GET',
        `/_admin/events/deliveries${q}`,
      );
      return {
        data,
        text: `${(data.deliveries ?? []).length} deliveries`,
      };
    },
  },
  {
    path: ['event', 'dead-letters'],
    summary: 'List dead-lettered event deliveries',
    usage: 'platform event dead-letters [--json]',
    async run(context): Promise<CommandResult> {
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ deadLetters: unknown[] }>(
        paths,
        ws.file.workspaceId,
        'GET',
        '/_admin/events/dead-letters',
      );
      return {
        data,
        text:
          (data.deadLetters ?? [])
            .map((d) => {
              const row = d as { id: string; eventType: string; reason: string };
              return `${row.id} ${row.eventType} (${row.reason})`;
            })
            .join('\n') || 'No dead letters',
      };
    },
  },
  {
    path: ['event', 'replay'],
    summary: 'Replay a dead-lettered event explicitly',
    usage: 'platform event replay <dead-letter-id> [--json]',
    async run(context): Promise<CommandResult> {
      const id = context.positionals[0];
      if (!id) throw new UsageError('dead-letter id required');
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ eventId: string }>(
        paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/events/replay',
        { id },
      );
      return { data, text: `Replayed as ${data.eventId}` };
    },
  },
];

export const jobCommands: readonly CommandDefinition[] = [
  {
    path: ['job', 'list'],
    summary: 'List durable jobs',
    usage: 'platform job list [--json]',
    async run(context): Promise<CommandResult> {
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ jobs: unknown[] }>(
        paths,
        ws.file.workspaceId,
        'GET',
        '/_admin/jobs',
      );
      return {
        data,
        text:
          (data.jobs ?? [])
            .map((j) => {
              const row = j as { id: string; status: string; handlerFunctionId: string };
              return `${row.id} ${row.status} ${row.handlerFunctionId}`;
            })
            .join('\n') || 'No jobs',
      };
    },
  },
  {
    path: ['job', 'enqueue'],
    summary: 'Enqueue a durable job',
    usage:
      'platform job enqueue --app <appId> --handler <fn> [--payload <json>] [--dedupe <key>] [--json]',
    options: {
      app: { type: 'string' },
      handler: { type: 'string' },
      payload: { type: 'string' },
      dedupe: { type: 'string' },
      delayMs: { type: 'string' },
    },
    async run(context): Promise<CommandResult> {
      const appId = context.values['app'];
      const handler = context.values['handler'];
      if (typeof appId !== 'string' || typeof handler !== 'string') {
        throw new UsageError('--app and --handler are required');
      }
      const { ws, paths } = await ensureRunner(context);
      const payload = parseJsonFlag(
        typeof context.values['payload'] === 'string' ? context.values['payload'] : undefined,
        '--payload',
      );
      const dedupe =
        typeof context.values['dedupe'] === 'string' ? context.values['dedupe'] : undefined;
      const delayRaw =
        typeof context.values['delayMs'] === 'string' ? context.values['delayMs'] : undefined;
      const data = await adminCall<{ jobId: string }>(
        paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/jobs/enqueue',
        {
          appId,
          handler,
          payload,
          ...(dedupe !== undefined ? { dedupeKey: dedupe } : {}),
          ...(delayRaw !== undefined ? { delayMs: Number(delayRaw) } : {}),
        },
      );
      return { data, text: `Enqueued job ${data.jobId}` };
    },
  },
  {
    path: ['job', 'cancel'],
    summary: 'Cancel a pending/leased job',
    usage: 'platform job cancel <job-id> [--json]',
    async run(context): Promise<CommandResult> {
      const id = context.positionals[0];
      if (!id) throw new UsageError('job id required');
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ job: unknown }>(
        paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/jobs/cancel',
        { id },
      );
      return { data, text: `Cancelled ${id}` };
    },
  },
  {
    path: ['job', 'show'],
    summary: 'Show a job by id',
    usage: 'platform job show <job-id> [--json]',
    async run(context): Promise<CommandResult> {
      const id = context.positionals[0];
      if (!id) throw new UsageError('job id required');
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ job: { id: string; status: string } }>(
        paths,
        ws.file.workspaceId,
        'GET',
        `/_admin/jobs/${encodeURIComponent(id)}`,
      );
      return { data, text: `${data.job.id} ${data.job.status}` };
    },
  },
  {
    path: ['job', 'retry'],
    summary: 'Retry a failed or dead-lettered job',
    usage: 'platform job retry <job-id> [--json]',
    async run(context): Promise<CommandResult> {
      const id = context.positionals[0];
      if (!id) throw new UsageError('job id required');
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ job: { id: string; status: string } }>(
        paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/jobs/retry',
        { id },
      );
      return { data, text: `Retried ${data.job.id} → ${data.job.status}` };
    },
  },
];

export const scheduleCommands: readonly CommandDefinition[] = [
  {
    path: ['schedule', 'list'],
    summary: 'List schedules',
    usage: 'platform schedule list [--json]',
    async run(context): Promise<CommandResult> {
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ schedules: unknown[] }>(
        paths,
        ws.file.workspaceId,
        'GET',
        '/_admin/schedules',
      );
      return {
        data,
        text:
          (data.schedules ?? [])
            .map((s) => {
              const row = s as { id: string; name: string; status: string; expression: string };
              return `${row.id} ${row.name} ${row.status} ${row.expression}`;
            })
            .join('\n') || 'No schedules',
      };
    },
  },
  {
    path: ['schedule', 'create'],
    summary: 'Create a schedule',
    usage:
      'platform schedule create --app <id> --name <name> --expression <cron|@every> --handler <fn> [--timezone <iana>] [--json]',
    options: {
      app: { type: 'string' },
      name: { type: 'string' },
      expression: { type: 'string' },
      handler: { type: 'string' },
      timezone: { type: 'string' },
      payload: { type: 'string' },
      missed: { type: 'string' },
    },
    async run(context): Promise<CommandResult> {
      const appId = context.values['app'];
      const name = context.values['name'];
      const expression = context.values['expression'];
      const handler = context.values['handler'];
      if (
        typeof appId !== 'string' ||
        typeof name !== 'string' ||
        typeof expression !== 'string' ||
        typeof handler !== 'string'
      ) {
        throw new UsageError('--app, --name, --expression, and --handler are required');
      }
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ schedule: { id: string } }>(
        paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/schedules',
        {
          appId,
          name,
          expression,
          handler,
          ...(typeof context.values['timezone'] === 'string'
            ? { timezone: context.values['timezone'] }
            : {}),
          ...(typeof context.values['payload'] === 'string'
            ? { payload: parseJsonFlag(context.values['payload'], '--payload') }
            : {}),
          ...(typeof context.values['missed'] === 'string'
            ? { missedFirePolicy: context.values['missed'] }
            : {}),
        },
      );
      return { data, text: `Created schedule ${data.schedule?.id}` };
    },
  },
  {
    path: ['schedule', 'pause'],
    summary: 'Pause a schedule',
    usage: 'platform schedule pause <id> [--json]',
    async run(context): Promise<CommandResult> {
      const id = context.positionals[0];
      if (!id) throw new UsageError('schedule id required');
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall(paths, ws.file.workspaceId, 'POST', '/_admin/schedules/pause', {
        id,
      });
      return { data, text: `Paused ${id}` };
    },
  },
  {
    path: ['schedule', 'resume'],
    summary: 'Resume a schedule',
    usage: 'platform schedule resume <id> [--json]',
    async run(context): Promise<CommandResult> {
      const id = context.positionals[0];
      if (!id) throw new UsageError('schedule id required');
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall(paths, ws.file.workspaceId, 'POST', '/_admin/schedules/resume', {
        id,
      });
      return { data, text: `Resumed ${id}` };
    },
  },
  {
    path: ['schedule', 'delete'],
    summary: 'Delete a schedule',
    usage: 'platform schedule delete <id> [--json]',
    async run(context): Promise<CommandResult> {
      const id = context.positionals[0];
      if (!id) throw new UsageError('schedule id required');
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall(paths, ws.file.workspaceId, 'POST', '/_admin/schedules/delete', {
        id,
      });
      return { data, text: `Deleted ${id}` };
    },
  },
  {
    path: ['schedule', 'fires'],
    summary: 'List schedule fire records',
    usage: 'platform schedule fires <id> [--json]',
    async run(context): Promise<CommandResult> {
      const id = context.positionals[0];
      if (!id) throw new UsageError('schedule id required');
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ fires: unknown[] }>(
        paths,
        ws.file.workspaceId,
        'GET',
        `/_admin/schedules/fires?id=${encodeURIComponent(id)}`,
      );
      return { data, text: `${(data.fires ?? []).length} fires` };
    },
  },
  {
    path: ['schedule', 'run'],
    summary: 'Force an active schedule to fire once now',
    usage: 'platform schedule run <id> [--json]',
    async run(context): Promise<CommandResult> {
      const id = context.positionals[0];
      if (!id) throw new UsageError('schedule id required');
      const { ws, paths } = await ensureRunner(context);
      const data = await adminCall<{ schedule: { id: string; status: string } }>(
        paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/schedules/run',
        { id },
      );
      return { data, text: `Triggered schedule ${data.schedule.id}` };
    },
  },
];
