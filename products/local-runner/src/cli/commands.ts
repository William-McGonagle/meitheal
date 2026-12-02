import { SUPPORTED_PROTOCOL_VERSIONS, satisfies, PlatformError } from '@meitheal/contracts';
import { SDK_VERSION } from '@meitheal/sdk';
import {
  initWorkspace,
  probeRunnerLock,
  readWorkspace,
  resolveWorkspaceRoot,
  workspacePaths,
  workspaceStatus,
} from '@meitheal/adapter-local';
import { closeSync, existsSync, openSync, statSync, createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { startRunner } from '../runtime/runner.js';
import { tailLines } from '../runtime/logger.js';
import { ACCEPTED_SDK_RANGE, RUNNER_VERSION } from '../runtime/runtime-info.js';
import { stopRunner, waitForRunner } from '../runtime/control.js';
import { identityCommands } from '../auth/identity-commands.js';
import { apiKeyCommands } from '../auth/api-key-commands.js';
import { schemaCommands } from '../data/schema-commands.js';
import { adapterCommands } from '../data/adapter-commands.js';
import { migrationCommands } from '../data/migration-commands.js';
import { appCommands } from '../apps/app-commands.js';
import { appInstallCommands } from '../apps/app-install-commands.js';
import { functionCommands } from '../functions/functions-commands.js';
import { uiCommands } from '../ui/ui-commands.js';
import { eventCommands, jobCommands, scheduleCommands } from '../events/events-commands.js';
import { workflowCommands } from '../workflows/workflows-commands.js';
import { upgradeCommands } from '../workspace/upgrade-commands.js';
import { workspaceCommands } from '../workspace/workspace-commands.js';
import { catalogCommands } from '../catalog/catalog-commands.js';
import { mcpCommands } from '../mcp/mcp-commands.js';
import { startDevOverlay } from '../workspace/dev-overlay.js';
import { listLinkedApps } from '../apps/linked-apps.js';
import { CONTROL_SCHEMA_VERSION, diagnoseControlDb } from '@meitheal/adapter-sqlite';
import type { CommandContext, CommandDefinition } from './cli.js';
import { EXIT_FAILED, UsageError } from './cli.js';
import { resolve } from 'node:path';

/** SDK versions the runner accepts. Apps outside this range are rejected at handshake. */
export const REQUIRED_NODE_RANGE = '>=24.16.0 <25.0.0';

export interface VersionInfo {
  runner: string;
  sdk: string;
  protocol: string[];
  acceptedSdkRange: string;
  node: string;
}

export function versionInfo(nodeVersion = process.versions.node): VersionInfo {
  return {
    runner: RUNNER_VERSION,
    sdk: SDK_VERSION,
    protocol: [...SUPPORTED_PROTOCOL_VERSIONS],
    acceptedSdkRange: ACCEPTED_SDK_RANGE,
    node: nodeVersion,
  };
}

export type CheckStatus = 'ok' | 'warn' | 'error';
export interface DoctorCheck {
  id: string;
  status: CheckStatus;
  message: string;
}

/** Initial target matrix from the spec. Promote an entry into VERIFIED_MATRIX only with evidence in docs/platform-support.md. */
const TARGET_MATRIX = new Set(['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64']);
/** Hosts that have passed packaged smoke + gate evidence (Phase 17.01). Keep in sync with docs/platform-support.md. */
const VERIFIED_MATRIX = new Set(['darwin-x64']);

export function runDoctorChecks(env: {
  nodeVersion: string;
  platform: string;
  arch: string;
  /** Version reported by the built-in SQLite, or undefined when node:sqlite is unavailable. */
  sqliteVersion?: string | undefined;
}): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  checks.push(
    satisfies(env.nodeVersion, REQUIRED_NODE_RANGE)
      ? {
          id: 'node-version',
          status: 'ok',
          message: `Node ${env.nodeVersion} satisfies ${REQUIRED_NODE_RANGE}`,
        }
      : {
          id: 'node-version',
          status: 'error',
          message: `Node ${env.nodeVersion} does not satisfy ${REQUIRED_NODE_RANGE}`,
        },
  );
  const key = `${env.platform}-${env.arch}`;
  checks.push(
    VERIFIED_MATRIX.has(key)
      ? {
          id: 'os-arch',
          status: 'ok',
          message: `${key} verified (see docs/platform-support.md)`,
        }
      : TARGET_MATRIX.has(key)
        ? {
            id: 'os-arch',
            status: 'warn',
            message: `${key} is a target platform but is not yet verified (spec Phase 17.01)`,
          }
        : {
            id: 'os-arch',
            status: 'warn',
            message: `${key} is outside the initial target matrix; unsupported until verified`,
          },
  );
  checks.push(
    env.sqliteVersion
      ? {
          id: 'sqlite',
          status: 'ok',
          message: `node:sqlite available (SQLite ${env.sqliteVersion})`,
        }
      : {
          id: 'sqlite',
          status: 'error',
          message: 'node:sqlite is unavailable in this Node runtime',
        },
  );
  return checks;
}

/** Workspace-level checks. Read-only: never creates, migrates, or modifies anything. */
export function workspaceChecks(root: string): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  try {
    // Prefer readWorkspace + diagnose so newer-than-supported control DBs report a structured
    // control-db error instead of failing the whole workspaceStatus() call.
    const workspace = readWorkspace(root);
    const paths = workspace.paths;
    checks.push({
      id: 'workspace',
      status: 'ok',
      message: `Workspace ${workspace.file.workspaceId} at ${paths.root}`,
    });
    checks.push(
      existsSync(paths.initMarker)
        ? {
            id: 'init',
            status: 'error',
            message:
              'An interrupted "meitheal init" was found; re-run "meitheal init" in this directory to finish it',
          }
        : { id: 'init', status: 'ok', message: 'Initialization is complete' },
    );
    const diagnosis = diagnoseControlDb(paths.controlDb);
    if (diagnosis.kind === 'newer-than-supported') {
      checks.push({
        id: 'control-db',
        status: 'error',
        message: `Control database is newer than this runner (supported ${CONTROL_SCHEMA_VERSION}); upgrade the runner — no downgrade is attempted`,
      });
    } else if (diagnosis.kind === 'drift' || diagnosis.kind === 'gap') {
      checks.push({
        id: 'control-db',
        status: 'error',
        message: diagnosis.message,
      });
    } else if (diagnosis.kind === 'needs-upgrade') {
      checks.push({
        id: 'control-db',
        status: 'warn',
        message: `Control database has ${diagnosis.pending.length} pending migration(s); run \`meitheal upgrade\` (or start, which backs up then migrates)`,
      });
    } else {
      checks.push({
        id: 'control-db',
        status: 'ok',
        message: `Control database is current (${diagnosis.applied.length} migrations, ${CONTROL_SCHEMA_VERSION})`,
      });
    }
    const lock = probeRunnerLock(paths);
    checks.push({
      id: 'runner-lock',
      status: 'ok',
      message: lock.held
        ? `A runner is active${lock.holder ? ` (pid ${lock.holder.pid}${lock.holder.port ? `, port ${lock.holder.port}` : ''})` : ''}`
        : 'No runner is active',
    });
  } catch (error) {
    checks.push({
      id: 'workspace',
      status: 'error',
      message: error instanceof PlatformError ? error.message : 'Workspace could not be read',
    });
  }
  return checks;
}

async function sqliteVersion(): Promise<string | undefined> {
  try {
    await import('node:sqlite');
    return process.versions.sqlite;
  } catch {
    return undefined;
  }
}

function discoverRootOrUndefined(context: CommandContext): string | undefined {
  try {
    return resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
  } catch (error) {
    // An explicit --workspace that does not exist is an error; mere absence of any workspace is not.
    if (context.workspace !== undefined) throw error;
    return undefined;
  }
}

export const commands: readonly CommandDefinition[] = [
  {
    path: ['version'],
    summary: 'Print runner, SDK, protocol and Node versions',
    usage: 'meitheal version [--json]',
    run: () => {
      const info = versionInfo();
      return {
        data: info,
        text: [
          `meitheal local runner ${info.runner}`,
          `sdk ${info.sdk} (accepted range ${info.acceptedSdkRange})`,
          `protocol ${info.protocol.join(', ')}`,
          `node ${info.node}`,
        ].join('\n'),
      };
    },
  },
  {
    path: ['init'],
    summary: 'Create a new workspace in a directory (default: current directory)',
    usage: 'meitheal init [directory] [--name <name>] [--json]',
    options: { name: { type: 'string' } },
    run: (context) => {
      if (context.positionals.length > 1) throw new UsageError('init takes at most one directory');
      const target = resolve(context.io.cwd(), context.positionals[0] ?? '.');
      const name = context.values['name'];
      const { workspace, recovered } = initWorkspace(
        target,
        typeof name === 'string' ? { name } : {},
      );
      return {
        data: { root: workspace.paths.root, workspaceId: workspace.file.workspaceId, recovered },
        text: [
          `${recovered ? 'Recovered and completed initialization of' : 'Initialized'} workspace ${workspace.file.workspaceId}`,
          `  at ${workspace.paths.root}`,
          'Next: cd into it, then run "meitheal status".',
        ].join('\n'),
      };
    },
  },
  {
    path: ['status'],
    summary: 'Show the workspace and whether a runner is active',
    usage: 'meitheal status [--workspace <dir>] [--json]',
    run: (context) => {
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const status = workspaceStatus(root);
      const lock = probeRunnerLock(workspacePaths(root));
      const runner = lock.held
        ? { active: true, ...(lock.holder ? { pid: lock.holder.pid, port: lock.holder.port } : {}) }
        : { active: false };
      return {
        data: { ...status, runner },
        text: [
          `workspace ${status.workspaceId}${status.name ? ` (${status.name})` : ''}`,
          `  root:        ${status.root}`,
          `  format:      ${status.formatVersion}`,
          `  control db:  ${status.control.applied.length} migration(s) applied, ${status.control.pending.length} pending`,
          `  runner:      ${
            runner.active
              ? `active${'pid' in runner ? ` (pid ${runner.pid}${runner.port ? `, http://127.0.0.1:${runner.port}` : ''})` : ''}`
              : 'not running'
          }`,
          ...(status.interruptedInit
            ? ['  WARNING: interrupted init detected; re-run "meitheal init" here']
            : []),
        ].join('\n'),
      };
    },
  },

  {
    path: ['start'],
    summary: 'Start the workspace runner (foreground; --background detaches)',
    usage: 'meitheal start [--background] [--port <n>] [--workspace <dir>] [--json]',
    options: { background: { type: 'boolean', default: false }, port: { type: 'string' } },
    run: async (context) => {
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const port = parsePort(context.values['port']);
      if (context.values['background'] === true) return startInBackground(context, root, port);
      return runForeground(context, root, port, 'start');
    },
  },
  {
    path: ['dev'],
    summary:
      'Start local server, watch linked source projects, rebuild overlays (retain last-good on errors)',
    usage: 'meitheal dev [--port <n>] [--debounce <ms>] [--no-watch] [--workspace <dir>] [--json]',
    options: {
      port: { type: 'string' },
      debounce: { type: 'string' },
      'no-watch': { type: 'boolean', default: false },
    },
    run: async (context) => {
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const debounceRaw = context.values['debounce'];
      const debounceMs =
        debounceRaw === undefined
          ? undefined
          : (() => {
              const n = Number(debounceRaw);
              if (!Number.isInteger(n) || n < 50 || n > 60_000) {
                throw new UsageError('--debounce must be an integer from 50 to 60000');
              }
              return n;
            })();
      return runForeground(context, root, parsePort(context.values['port']), 'dev', {
        watch: context.values['no-watch'] !== true,
        ...(debounceMs !== undefined ? { debounceMs } : {}),
      });
    },
  },
  {
    path: ['stop'],
    summary: 'Stop the workspace runner gracefully',
    usage: 'meitheal stop [--workspace <dir>] [--json]',
    run: async (context) => {
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const workspace = readWorkspace(root);
      const result = await stopRunner(workspace.paths, workspace.file.workspaceId);
      return {
        data: result,
        text: result.wasRunning
          ? `Stopped runner (pid ${result.pid}).`
          : 'No runner is active for this workspace.',
      };
    },
  },
  {
    path: ['logs'],
    summary: 'Show runner logs (JSON lines)',
    usage: 'meitheal logs [--lines <n>] [--follow] [--workspace <dir>]',
    options: { lines: { type: 'string' }, follow: { type: 'boolean', default: false } },
    run: async (context) => {
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const file = join(workspacePaths(root).logsDir, 'runner.log');
      const n = context.values['lines'] === undefined ? 50 : Number(context.values['lines']);
      if (!Number.isInteger(n) || n < 1 || n > 10_000)
        throw new UsageError('--lines must be an integer from 1 to 10000');
      // Capture the offset before the tail read so lines written in between are not lost.
      const startOffset = existsSync(file) ? statSync(file).size : 0;
      const lines = existsSync(file) ? tailLines(file, n) : [];
      if (context.values['follow'] === true) {
        // runner.log is JSON lines, so streaming is identical with and without --json; with --json
        // the final `{ok,data}` envelope is emitted after the stream ends (SIGINT/SIGTERM).
        for (const line of lines) context.io.stdout(`${line}\n`);
        await followFile(
          file,
          (chunk) => context.io.stdout(chunk),
          context.io.signal ?? signalToAbort(),
          startOffset,
        );
        return { data: { followed: true }, text: '' };
      }
      return { data: { lines }, text: lines.join('\n') };
    },
  },
  {
    path: ['doctor'],
    summary: 'Check the environment and workspace for problems',
    usage: 'meitheal doctor [--workspace <dir>] [--json]',
    run: async (context) => {
      const checks = runDoctorChecks({
        nodeVersion: process.versions.node,
        platform: process.platform,
        arch: process.arch,
        sqliteVersion: await sqliteVersion(),
      });
      const root = discoverRootOrUndefined(context);
      if (root) checks.push(...workspaceChecks(root));
      else
        checks.push({
          id: 'workspace',
          status: 'warn',
          message: 'No workspace found from the current directory (run "meitheal init")',
        });
      const failed = checks.some((c) => c.status === 'error');
      const icon = { ok: '✔', warn: '!', error: '✖' } as const;
      return {
        data: { checks },
        text: checks.map((c) => `${icon[c.status]} ${c.id}: ${c.message}`).join('\n'),
        exitCode: failed ? EXIT_FAILED : 0,
      };
    },
  },
  ...functionCommands,
  ...uiCommands,
  ...eventCommands,
  ...jobCommands,
  ...scheduleCommands,
  ...workflowCommands,
  ...identityCommands,
  ...apiKeyCommands,
  ...schemaCommands,
  ...migrationCommands,
  ...adapterCommands,
  ...appCommands,
  ...appInstallCommands,
  ...workspaceCommands,
  ...catalogCommands,
  ...mcpCommands,
  ...upgradeCommands,
];

function parsePort(value: string | boolean | undefined): number {
  if (value === undefined) return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535)
    throw new UsageError('--port must be an integer from 0 to 65535');
  return n;
}

async function runForeground(
  context: CommandContext,
  root: string,
  port: number,
  mode: 'start' | 'dev',
  devOptions?: { watch?: boolean; debounceMs?: number },
) {
  const runner = await startRunner({ root, port, handleSignals: true });
  let overlay: ReturnType<typeof startDevOverlay> | undefined;
  if (mode === 'dev') {
    const linked = listLinkedApps(runner.workspace.paths);
    overlay = startDevOverlay({
      paths: runner.workspace.paths,
      logger: {
        log: (level, msg, fields) => {
          if (!context.json) {
            const extra = fields ? ` ${JSON.stringify(fields)}` : '';
            context.io.stderr(`[dev ${level}] ${msg}${extra}\n`);
          }
        },
      },
      watch: devOptions?.watch !== false,
      ...(devOptions?.debounceMs !== undefined ? { debounceMs: devOptions.debounceMs } : {}),
      onReload: (epoch, appId) => {
        if (!context.json) {
          context.io.stdout(`Hot reload epoch=${epoch} app=${appId} (shell: GET /api/dev)\n`);
        }
      },
    });
    if (!context.json) {
      context.io.stdout(
        `Dev overlay watching ${linked.length} linked app(s). ` +
          'Broken builds retain last-good artifacts; destructive schemas/grants are never auto-applied.\n',
      );
    }
  }
  if (!context.json) {
    context.io.stdout(
      `Runner ${mode === 'dev' ? '(dev) ' : ''}listening on ${runner.url} (pid ${process.pid}, epoch ${runner.epoch})\n` +
        'Open the shell URL in a browser. Press Ctrl+C to stop.\n',
    );
  }
  try {
    await runner.stopped;
  } finally {
    overlay?.stop();
  }
  return { data: { url: runner.url, stopped: true }, text: 'Runner stopped.' };
}

async function startInBackground(context: CommandContext, root: string, port: number) {
  const workspace = readWorkspace(root);
  if (probeRunnerLock(workspace.paths).held) {
    throw new PlatformError('CONFLICT', 'A runner is already active for this workspace');
  }
  const bin = fileURLToPath(new URL('../bin.js', import.meta.url));
  if (!existsSync(bin))
    throw new PlatformError('INTERNAL', 'Background start requires the built CLI (dist/bin.js)');
  const outFile = join(workspace.paths.logsDir, 'runner.out');
  const fd = openSync(outFile, 'a', 0o600);
  try {
    const args = [bin, 'start', '--workspace', root, ...(port ? ['--port', String(port)] : [])];
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    let exited: number | null | undefined;
    child.on('exit', (code) => {
      exited = code;
    });
    child.unref();
    const ready = await waitForRunner(workspace.paths, workspace.file.workspaceId, 10_000);
    if (!ready) {
      const tail = existsSync(outFile) ? tailLines(outFile, 5).join(' | ') : '';
      throw new PlatformError(
        'INTERNAL',
        `Background runner did not become healthy${exited !== undefined ? ` (exited ${exited})` : ''}${tail ? `: ${tail}` : ''}`,
      );
    }
    const url = `http://127.0.0.1:${ready.info.port}`;
    return {
      data: { url, pid: ready.info.pid, epoch: ready.info.epoch },
      text: `Runner started in the background (pid ${ready.info.pid}) at ${url}\nStop it with "meitheal stop"; logs: "meitheal logs".`,
    };
  } finally {
    closeSync(fd);
  }
}

/** Last `n` lines of a (bounded-size) log file. */

/** Stream appended content from `file` until `signal` aborts. Polls; survives rotation by restarting at 0. */
export async function followFile(
  file: string,
  write: (chunk: string) => void,
  signal: AbortSignal,
  startOffset?: number,
): Promise<void> {
  let offset = startOffset ?? (existsSync(file) ? statSync(file).size : 0);
  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      const onAbort = () => (clearTimeout(t), resolve());
      const t = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, 250);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    if (signal.aborted) break;
    if (!existsSync(file)) continue;
    const size = statSync(file).size;
    if (size < offset) offset = 0; // rotated
    if (size > offset) {
      const stream = createReadStream(file, { start: offset, end: size - 1, encoding: 'utf8' });
      for await (const chunk of stream) write(chunk as string);
      offset = size;
    }
  }
}

function signalToAbort(): AbortSignal {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return controller.signal;
}
