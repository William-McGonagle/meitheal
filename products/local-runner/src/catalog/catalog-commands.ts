/**
 * `platform types` and `platform catalog export` (Phase 14.04).
 */
import { resolve } from 'node:path';
import { openControlDb } from '@meitheal/adapter-sqlite';
import { readWorkspace, resolveWorkspaceRoot } from '@meitheal/adapter-local';
import { UsageError, type CommandDefinition } from '../cli/cli.js';
import { exportAuthorizedCatalog } from './catalog-export.js';

export const catalogCommands: readonly CommandDefinition[] = [
  {
    path: ['types'],
    summary:
      'Generate workspace authorized catalog + agent docs (schemas/functions/UI/events/grants/capabilities)',
    usage: 'platform types [--out <dir>] [--workspace <dir>] [--json]',
    options: { out: { type: 'string' } },
    run: async (context) => {
      if (context.positionals.length > 0) {
        throw new UsageError('usage: platform types [--out <dir>]');
      }
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const ws = readWorkspace(root);
      const outFlag = context.values['out'];
      const outDir =
        typeof outFlag === 'string' ? resolve(context.io.cwd(), outFlag) : ws.paths.generatedDir;
      const opened = openControlDb(ws.paths.controlDb);
      try {
        const result = await exportAuthorizedCatalog({
          controlDb: opened.db,
          paths: ws.paths,
          outDir,
        });
        return {
          data: {
            outDir: result.outDir,
            fingerprint: result.fingerprint,
            files: result.files,
            filtered: result.filtered,
          },
          text: [
            `Generated catalog under ${result.outDir}`,
            `  fingerprint: ${result.fingerprint}`,
            `  files: ${result.files.join(', ')}`,
          ].join('\n'),
        };
      } finally {
        opened.db.close();
      }
    },
  },
  {
    path: ['catalog', 'export'],
    summary: 'Export the authorized machine-readable catalog (same as `types`, explicit path)',
    usage:
      'platform catalog export [--out <dir>] [--as-user <userId>] [--as-role <role>] [--cursor-rules] [--workspace <dir>] [--json]',
    options: {
      out: { type: 'string' },
      'as-user': { type: 'string' },
      'as-role': { type: 'string' },
      'cursor-rules': { type: 'boolean', default: false },
    },
    run: async (context) => {
      if (context.positionals.length > 0) {
        throw new UsageError('usage: platform catalog export [--out <dir>]');
      }
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const ws = readWorkspace(root);
      const outFlag = context.values['out'];
      const outDir =
        typeof outFlag === 'string'
          ? resolve(context.io.cwd(), outFlag)
          : resolve(ws.paths.generatedDir, 'catalog');
      const asUser = context.values['as-user'];
      const asRole = context.values['as-role'];
      const subject =
        typeof asUser === 'string' || typeof asRole === 'string'
          ? {
              ...(typeof asUser === 'string' ? { userId: asUser } : {}),
              ...(typeof asRole === 'string'
                ? { roleIds: asRole.split(',').map((s) => s.trim()) }
                : {}),
            }
          : undefined;
      const writeCursorRules = context.values['cursor-rules'] === true;
      const opened = openControlDb(ws.paths.controlDb);
      try {
        const result = await exportAuthorizedCatalog({
          controlDb: opened.db,
          paths: ws.paths,
          outDir,
          writeCursorRules,
          ...(subject !== undefined ? { subject } : {}),
        });
        return {
          data: {
            outDir: result.outDir,
            fingerprint: result.fingerprint,
            files: result.files,
            filtered: result.filtered,
          },
          text: [
            `Catalog exported to ${result.outDir}`,
            `  fingerprint: ${result.fingerprint}`,
            `  filtered: ${result.filtered}`,
          ].join('\n'),
        };
      } finally {
        opened.db.close();
      }
    },
  },
];
