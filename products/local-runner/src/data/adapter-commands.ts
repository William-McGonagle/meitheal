import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { PlatformError } from '@meitheal/contracts';
import { readWorkspace, resolveWorkspaceRoot } from '@meitheal/adapter-local';
import { adminCall } from '../runtime/admin-client.js';
import { MAX_MAPPINGS_BYTES } from './adapter-store.js';
import { UsageError, type CommandContext, type CommandDefinition } from '../cli/cli.js';

function workspaceOf(context: CommandContext) {
  return readWorkspace(
    resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() }),
  );
}

interface AdapterListEntry {
  schemaId: string;
  fromVersion: string;
  toVersion: string;
  digest: string;
}

export const adapterCommands: readonly CommandDefinition[] = [
  {
    path: ['adapter', 'put'],
    summary: 'Store explicit schema adapter mappings (from→to) as a workspace JSON file',
    usage:
      'platform adapter put <schemaId> <fromVersion> <toVersion> <file.json> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [schemaId, fromVersion, toVersion, file, ...extra] = context.positionals;
      if (
        schemaId === undefined ||
        fromVersion === undefined ||
        toVersion === undefined ||
        file === undefined ||
        extra.length > 0
      ) {
        throw new UsageError(
          'usage: platform adapter put <schemaId> <fromVersion> <toVersion> <file.json>',
        );
      }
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
      let mappings: unknown;
      try {
        mappings = JSON.parse(text);
      } catch {
        throw new PlatformError('VALIDATION_FAILED', `${file} is not valid JSON`);
      }
      const ws = workspaceOf(context);
      const data = await adminCall<{
        schemaId: string;
        fromVersion: string;
        toVersion: string;
        digest: string;
        diagnostics: unknown[];
        requiredMappings: unknown[];
      }>(ws.paths, ws.file.workspaceId, 'POST', '/_admin/adapters', {
        schemaId,
        fromVersion,
        toVersion,
        mappings,
      });
      return {
        data,
        text: `Stored adapter mappings ${data.schemaId} ${data.fromVersion}→${data.toVersion} (${data.digest}).`,
      };
    },
  },
  {
    path: ['adapter', 'show'],
    summary: 'Show stored explicit adapter mappings for a schema version pair',
    usage:
      'platform adapter show <schemaId> <fromVersion> <toVersion> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [schemaId, fromVersion, toVersion, ...extra] = context.positionals;
      if (
        schemaId === undefined ||
        fromVersion === undefined ||
        toVersion === undefined ||
        extra.length > 0
      ) {
        throw new UsageError('usage: platform adapter show <schemaId> <fromVersion> <toVersion>');
      }
      const ws = workspaceOf(context);
      const qs = new URLSearchParams({
        schemaId,
        fromVersion,
        toVersion,
      });
      const { adapter } = await adminCall<{
        adapter: AdapterListEntry & { mappings: { fields: unknown[] } };
      }>(ws.paths, ws.file.workspaceId, 'GET', `/_admin/adapters?${qs.toString()}`);
      return {
        data: { adapter },
        text: `${adapter.schemaId}  ${adapter.fromVersion}→${adapter.toVersion}  ${adapter.digest}\n${adapter.mappings.fields.length} explicit field mapping(s)`,
      };
    },
  },
  {
    path: ['adapter', 'list'],
    summary: 'List stored adapter mappings (optionally filtered by schemaId)',
    usage: 'platform adapter list [<schemaId>] [--workspace <dir>] [--json]',
    run: async (context) => {
      const [schemaId, ...extra] = context.positionals;
      if (extra.length > 0) {
        throw new UsageError('usage: platform adapter list [<schemaId>]');
      }
      const ws = workspaceOf(context);
      const path =
        schemaId === undefined
          ? '/_admin/adapters'
          : `/_admin/adapters?schemaId=${encodeURIComponent(schemaId)}`;
      const { adapters } = await adminCall<{ adapters: AdapterListEntry[] }>(
        ws.paths,
        ws.file.workspaceId,
        'GET',
        path,
      );
      return {
        data: { adapters },
        text:
          adapters.length === 0
            ? 'No adapter mappings stored.'
            : adapters
                .map((a) => `${a.schemaId}  ${a.fromVersion}→${a.toVersion}  ${a.digest}`)
                .join('\n'),
      };
    },
  },
];
