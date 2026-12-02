import { readWorkspace, resolveWorkspaceRoot } from '@meitheal/adapter-local';
import { adminCall } from '../runtime/admin-client.js';
import { UsageError, type CommandContext, type CommandDefinition } from '../cli/cli.js';

/**
 * `platform api-key …` — control-plane API keys for `authMode: 'api-key'` routes/functions (ADR-0013).
 * Mirrors `platform grant` / `platform user`: goes through the runner's CLI-only admin channel, so it needs a
 * running runner and the owner-readable per-run admin key (no browser session is involved).
 */

interface ApiKeyView {
  id: string;
  appId: string;
  name: string;
  keyPrefix: string;
  principalId: string;
  scopes: { routes: string[]; functions: string[] };
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  expiresAt: string | null;
}

function workspaceOf(context: CommandContext) {
  return readWorkspace(
    resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() }),
  );
}

function listOption(context: CommandContext, name: string): string[] {
  const raw = context.values[name] as unknown;
  if (raw === undefined) return [];
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw) && raw.every((v): v is string => typeof v === 'string')) return raw;
  throw new UsageError(`--${name} must be a string`);
}

const formatKey = (k: ApiKeyView): string => {
  const state = k.revokedAt ? 'revoked' : k.expiresAt ? `expires ${k.expiresAt}` : 'active';
  const scopes = [
    ...k.scopes.routes.map((r) => `route:${r}`),
    ...k.scopes.functions.map((f) => `function:${f}`),
  ].join(',');
  return `${k.id}  pak_${k.keyPrefix}…  ${k.name.padEnd(20)} ${state.padEnd(10)} [${scopes}]  last-used=${k.lastUsedAt ?? 'never'}`;
};

export const apiKeyCommands: readonly CommandDefinition[] = [
  {
    path: ['api-key', 'create'],
    summary: 'Create an API key for an installed app (the secret is shown once)',
    usage:
      'platform api-key create --app <id> --name <name> [--scope-route <id|*>]... [--scope-function <id>]... [--expires <ISO>] [--workspace <dir>] [--json]',
    options: {
      app: { type: 'string' },
      name: { type: 'string' },
      'scope-route': { type: 'string', multiple: true },
      'scope-function': { type: 'string', multiple: true },
      expires: { type: 'string' },
    },
    run: async (context) => {
      if (context.positionals.length > 0) {
        throw new UsageError('api-key create takes no positional arguments');
      }
      const app = context.values['app'];
      const name = context.values['name'];
      if (typeof app !== 'string' || typeof name !== 'string') {
        throw new UsageError('--app <id> and --name <name> are required');
      }
      const routes = listOption(context, 'scope-route');
      const functions = listOption(context, 'scope-function');
      if (routes.length + functions.length === 0) {
        throw new UsageError(
          'At least one --scope-route <id|*> or --scope-function <id> is required (default deny)',
        );
      }
      const expires = context.values['expires'];
      const ws = workspaceOf(context);
      const data = await adminCall<{ key: ApiKeyView; secret: string }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/api-keys',
        {
          appId: app,
          name,
          scopes: { routes, functions },
          ...(typeof expires === 'string' ? { expiresAt: expires } : {}),
        },
      );
      context.io.stderr(
        'warning: this secret is shown ONCE and cannot be retrieved later. Store it now.\n',
      );
      return {
        data,
        text: [
          `Created API key ${data.key.id} for ${data.key.appId} (${data.key.name}).`,
          formatKey(data.key),
          `secret: ${data.secret}`,
        ].join('\n'),
      };
    },
  },
  {
    path: ['api-key', 'list'],
    summary: 'List API keys for an app (never shows secrets)',
    usage: 'platform api-key list --app <id> [--workspace <dir>] [--json]',
    options: { app: { type: 'string' } },
    run: async (context) => {
      const app = context.values['app'];
      if (typeof app !== 'string' || context.positionals.length > 0) {
        throw new UsageError('usage: platform api-key list --app <id>');
      }
      const ws = workspaceOf(context);
      const { keys } = await adminCall<{ keys: ApiKeyView[] }>(
        ws.paths,
        ws.file.workspaceId,
        'GET',
        `/_admin/api-keys?app=${encodeURIComponent(app)}`,
      );
      return {
        data: { keys },
        text: keys.length === 0 ? 'No API keys.' : keys.map(formatKey).join('\n'),
      };
    },
  },
  {
    path: ['api-key', 'revoke'],
    summary: 'Revoke an API key (effective on the next request)',
    usage: 'platform api-key revoke <keyId> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [keyId, ...extra] = context.positionals;
      if (keyId === undefined || extra.length > 0) {
        throw new UsageError('usage: platform api-key revoke <keyId>');
      }
      const ws = workspaceOf(context);
      const { key } = await adminCall<{ key: ApiKeyView }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/api-keys/revoke',
        { keyId },
      );
      return { data: { key }, text: `Revoked ${key.id}.` };
    },
  },
];
