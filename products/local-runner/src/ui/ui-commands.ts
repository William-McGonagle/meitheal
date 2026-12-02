/**
 * CLI: `platform ui views` and `platform ui render <appId> <viewId> [--as <userId>]`
 */

import { PlatformError, type JsonValue } from '@meitheal/contracts';
import { createAppRegistry, openControlDb } from '@meitheal/adapter-sqlite';
import { resolveWorkspaceRoot, workspacePaths, readWorkspace } from '@meitheal/adapter-local';
import type { ManifestViewDeclare } from '@meitheal/manifest';
import type { CommandDefinition, CommandContext, CommandResult } from '../cli/cli.js';
import { UsageError } from '../cli/cli.js';
import { adminCall } from '../runtime/admin-client.js';
import { waitForRunner } from '../runtime/control.js';

function workspaceOf(context: CommandContext) {
  const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
  return readWorkspace(root);
}

export const uiCommands: readonly CommandDefinition[] = [
  {
    path: ['ui', 'views'],
    summary: 'List mountable UI views from the active release',
    usage: 'platform ui views [--workspace <dir>] [--json]',
    options: {},
    run: async (context) => {
      const ws = workspaceOf(context);
      const paths = workspacePaths(ws.paths.root);
      const ready = await waitForRunner(paths, ws.file.workspaceId, 1_500);
      if (ready?.info.port) {
        const data = await adminCall<{ views: readonly unknown[] }>(
          paths,
          ws.file.workspaceId,
          'GET',
          '/_admin/ui/views',
        );
        return {
          data,
          text:
            data.views.length === 0
              ? 'No mountable views.'
              : data.views
                  .map((v) => {
                    const row = v as {
                      appId: string;
                      viewId: string;
                      title: string;
                      navLabel?: string;
                    };
                    return `${row.appId}\t${row.viewId}\t${row.title}${row.navLabel ? `\t${row.navLabel}` : ''}`;
                  })
                  .join('\n'),
        };
      }
      // Offline: read manifests from control DB (no policy filtering without a principal).
      const { db } = openControlDb(paths.controlDb);
      try {
        const registry = createAppRegistry(db);
        const release = registry.getActiveRelease();
        const views: Array<{
          appId: string;
          viewId: string;
          title: string;
          navLabel?: string;
        }> = [];
        if (release) {
          for (const pin of release.apps) {
            if (pin.status !== 'active') continue;
            const published = registry.getVersion(pin.appId, pin.version);
            const declared = (published?.manifest.views ?? []) as readonly ManifestViewDeclare[];
            for (const v of declared) {
              views.push(
                v.navLabel === undefined
                  ? { appId: pin.appId, viewId: v.id, title: v.title }
                  : { appId: pin.appId, viewId: v.id, title: v.title, navLabel: v.navLabel },
              );
            }
          }
        }
        return {
          data: { views },
          text:
            views.length === 0
              ? 'No mountable views.'
              : views
                  .map(
                    (row) =>
                      `${row.appId}\t${row.viewId}\t${row.title}${row.navLabel ? `\t${row.navLabel}` : ''}`,
                  )
                  .join('\n'),
        };
      } finally {
        db.close();
      }
    },
  },
  {
    path: ['ui', 'render'],
    summary: 'Mount a view and print the initial protocol tree as JSON (agents)',
    usage: 'platform ui render <appId> <viewId> [--as <userId>] [--workspace <dir>] [--json]',
    options: {
      as: { type: 'string' },
    },
    run: async (context): Promise<CommandResult> => {
      if (context.positionals.length !== 2) {
        throw new UsageError('usage: platform ui render <appId> <viewId> [--as <userId>]');
      }
      const appId = context.positionals[0]!;
      const viewId = context.positionals[1]!;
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
      const as = typeof context.values['as'] === 'string' ? context.values['as'] : undefined;
      const data = await adminCall<{
        protocolVersion: string;
        sequence: number;
        tree: JsonValue;
      }>(
        paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/ui/render',
        {
          appId,
          viewId,
          ...(as !== undefined ? { as } : {}),
        },
        { timeoutMs: 60_000 },
      );
      return {
        data,
        text: JSON.stringify(data.tree, null, 2),
      };
    },
  },
];
