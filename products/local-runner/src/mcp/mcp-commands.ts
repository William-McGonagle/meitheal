/**
 * `platform mcp serve` — optional MCP catalog adapter (Phase 15.07).
 */
import { readFileSync } from 'node:fs';
import { adminKeyPath, readWorkspace, resolveWorkspaceRoot } from '@meitheal/adapter-local';
import { openControlDb } from '@meitheal/adapter-sqlite';
import { UsageError, type CommandDefinition } from '../cli/cli.js';
import { startMcpCatalogAdapter } from './mcp-server.js';
import { fetchHealth } from '../runtime/control.js';
import { probeRunnerLock, readRunnerInfo } from '@meitheal/adapter-local';

export const mcpCommands: readonly CommandDefinition[] = [
  {
    path: ['mcp', 'serve'],
    summary:
      'Start a loopback MCP catalog adapter (read-only discovery; --allow-invoke opts into side effects)',
    usage: 'platform mcp serve [--port <n>] [--allow-invoke] [--workspace <dir>] [--json]',
    options: {
      port: { type: 'string' },
      'allow-invoke': { type: 'boolean', default: false },
    },
    run: async (context) => {
      if (context.positionals.length > 0) {
        throw new UsageError('usage: platform mcp serve [--port <n>] [--allow-invoke]');
      }
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const ws = readWorkspace(root);
      const lock = probeRunnerLock(ws.paths);
      if (!lock.held) {
        throw new UsageError('mcp serve requires a running workspace runner (platform start)');
      }
      const info = readRunnerInfo(ws.paths);
      if (!info?.port) throw new UsageError('runner lock present but port unknown');
      const health = await fetchHealth(info.port);
      if (!health) throw new UsageError('runner is not healthy');

      const adminKey = readFileSync(adminKeyPath(ws.paths), 'utf8').trim();
      const opened = openControlDb(ws.paths.controlDb);
      const portFlag = context.values['port'];
      const port =
        typeof portFlag === 'string' && portFlag.length > 0 ? Number(portFlag) : undefined;
      if (port !== undefined && (!Number.isInteger(port) || port < 0)) {
        throw new UsageError('--port must be a non-negative integer');
      }
      const allowInvoke = context.values['allow-invoke'] === true;
      if (allowInvoke) {
        throw new UsageError(
          '--allow-invoke is reserved: start the MCP adapter programmatically with an invoke hook, or use platform function call',
        );
      }

      const adapter = await startMcpCatalogAdapter({
        controlDb: opened.db,
        paths: ws.paths,
        adminKey,
        ...(port !== undefined ? { port } : {}),
        allowInvoke: false,
      });

      const banner = `MCP catalog adapter (read-only) on ${adapter.url}\nAuth: Bearer <admin.key>\nCtrl+C to stop.\n`;
      context.io.stdout(banner);

      await new Promise<void>((resolve) => {
        const stop = () => {
          void adapter.stop().finally(() => {
            opened.db.close();
            resolve();
          });
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });

      return {
        data: { url: adapter.url, port: adapter.port, allowInvoke: false },
        text: `stopped ${adapter.url}`,
      };
    },
  },
];
