import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { readWorkspace, resolveWorkspaceRoot } from '@meitheal/adapter-local';
import { adminCall } from '../runtime/admin-client.js';
import { UsageError, type CommandContext, type CommandDefinition } from '../cli/cli.js';

interface UserView {
  id: string;
  displayName: string;
  roles: string[];
  disabledAt: string | null;
}

function workspaceOf(context: CommandContext) {
  return readWorkspace(
    resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() }),
  );
}

function openInBrowser(url: string): void {
  const [command, args]: [string, string[]] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '""', url]]
        : ['xdg-open', [url]];
  const child = spawn(command, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => undefined); // printing the URL is the fallback
  child.unref();
}

interface GrantView {
  id: string;
  subject: { kind: string; id: string };
  resource: string;
  operations: string[];
}

function parsePredicate(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError('--row-predicate must be valid JSON');
  }
}

const formatGrant = (g: GrantView): string =>
  `${g.id}  ${g.subject.kind}:${g.subject.id}  ${g.resource}  [${g.operations.join(',')}]`;

interface DatabaseView {
  id: string;
  alias: string;
  status: string;
  createdAt: string;
  sizeBytes: number | null;
}

const formatDatabase = (d: DatabaseView): string =>
  `${d.alias.padEnd(20)} ${d.id}  ${d.status}  ${d.sizeBytes ?? '?'} bytes`;

const formatUser = (u: UserView): string =>
  `${u.id}  ${u.roles.join(',').padEnd(9)} ${u.displayName}${u.disabledAt ? '  (disabled)' : ''}`;

export const identityCommands: readonly CommandDefinition[] = [
  {
    path: ['open'],
    summary: 'Open the workspace shell in a browser using a single-use sign-in link',
    usage: 'platform open [--no-open] [--as <userId>] [--workspace <dir>] [--json]',
    options: { 'no-open': { type: 'boolean', default: false }, as: { type: 'string' } },
    run: async (context) => {
      const ws = workspaceOf(context);
      const data = await adminCall<{
        code: string;
        expiresAt: string;
        url: string;
        userId: string;
      }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/exchange',
        context.values['as'] === undefined ? {} : { as: context.values['as'] },
      );
      const launch = context.values['no-open'] !== true && !context.json;
      if (launch) openInBrowser(data.url);
      return {
        data,
        text: [
          launch ? 'Opening the workspace in your browser.' : 'Sign-in link:',
          data.url,
          `Single-use; expires ${data.expiresAt}. It signs in the first browser that uses it.`,
        ].join('\n'),
      };
    },
  },
  {
    path: ['user', 'list'],
    summary: 'List local users and personas',
    usage: 'platform user list [--workspace <dir>] [--json]',
    run: async (context) => {
      const ws = workspaceOf(context);
      const { users } = await adminCall<{ users: UserView[] }>(
        ws.paths,
        ws.file.workspaceId,
        'GET',
        '/_admin/users',
      );
      return { data: { users }, text: users.map(formatUser).join('\n') };
    },
  },
  {
    path: ['user', 'add'],
    summary: 'Add a local persona (developer, member or viewer)',
    usage:
      'platform user add <displayName> --role <developer|member|viewer> [--workspace <dir>] [--json]',
    options: { role: { type: 'string' } },
    run: async (context) => {
      const [displayName, ...extra] = context.positionals;
      const role = context.values['role'];
      if (displayName === undefined || extra.length > 0 || typeof role !== 'string') {
        throw new UsageError(
          'usage: platform user add <displayName> --role <developer|member|viewer>',
        );
      }
      const ws = workspaceOf(context);
      const { user } = await adminCall<{ user: UserView }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/users',
        { displayName, role },
      );
      return { data: { user }, text: `Added ${formatUser(user)}` };
    },
  },
  {
    path: ['user', 'disable'],
    summary: 'Disable a local user and revoke its sessions',
    usage: 'platform user disable <userId> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [userId, ...extra] = context.positionals;
      if (userId === undefined || extra.length > 0) {
        throw new UsageError('usage: platform user disable <userId>');
      }
      const ws = workspaceOf(context);
      await adminCall(ws.paths, ws.file.workspaceId, 'POST', '/_admin/users/disable', { userId });
      return { data: { userId }, text: `Disabled ${userId} and revoked its sessions.` };
    },
  },
  {
    path: ['grant', 'list'],
    summary: 'List active access grants (default deny: no grant, no access)',
    usage: 'platform grant list [--workspace <dir>] [--json]',
    run: async (context) => {
      const ws = workspaceOf(context);
      const { grants } = await adminCall<{ grants: GrantView[] }>(
        ws.paths,
        ws.file.workspaceId,
        'GET',
        '/_admin/grants',
      );
      return { data: { grants }, text: grants.map(formatGrant).join('\n') };
    },
  },
  {
    path: ['grant', 'add'],
    summary: 'Grant a role or user permission on a resource',
    usage:
      'platform grant add --role <name> | --user <userId> --resource <pattern> --ops <read,create,update,delete,invoke,admin> [--fields <fieldId,...>] [--row-predicate <json>] [--workspace <dir>] [--json]',
    options: {
      role: { type: 'string' },
      user: { type: 'string' },
      resource: { type: 'string' },
      ops: { type: 'string' },
      fields: { type: 'string' },
      'row-predicate': { type: 'string' },
    },
    run: async (context) => {
      const { role, user, resource, ops } = context.values;
      if (
        context.positionals.length > 0 ||
        typeof resource !== 'string' ||
        typeof ops !== 'string' ||
        (typeof role === 'string') === (typeof user === 'string')
      ) {
        throw new UsageError(
          'usage: platform grant add (--role <name> | --user <userId>) --resource <pattern> --ops <a,b>',
        );
      }
      const ws = workspaceOf(context);
      const { grant } = await adminCall<{ grant: GrantView }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/grants',
        {
          subjectKind: typeof role === 'string' ? 'role' : 'user',
          subjectId: typeof role === 'string' ? role : user,
          resource,
          operations: ops.split(',').map((o) => o.trim()),
          ...(typeof context.values['fields'] === 'string'
            ? { fields: context.values['fields'].split(',').map((f) => f.trim()) }
            : {}),
          ...(typeof context.values['row-predicate'] === 'string'
            ? { rowPredicate: parsePredicate(context.values['row-predicate']) }
            : {}),
        },
      );
      return { data: { grant }, text: `Granted. ${formatGrant(grant)}` };
    },
  },
  {
    path: ['grant', 'revoke'],
    summary: 'Revoke an access grant (effective on the next request)',
    usage: 'platform grant revoke <grantId> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [grantId, ...extra] = context.positionals;
      if (grantId === undefined || extra.length > 0) {
        throw new UsageError('usage: platform grant revoke <grantId>');
      }
      const ws = workspaceOf(context);
      await adminCall(ws.paths, ws.file.workspaceId, 'POST', '/_admin/grants/revoke', { grantId });
      return { data: { grantId }, text: `Revoked ${grantId}.` };
    },
  },
  {
    path: ['database', 'list'],
    summary: 'List logical databases',
    usage: 'platform database list [--workspace <dir>] [--json]',
    run: async (context) => {
      const ws = workspaceOf(context);
      const { databases } = await adminCall<{ databases: DatabaseView[] }>(
        ws.paths,
        ws.file.workspaceId,
        'GET',
        '/_admin/databases',
      );
      return {
        data: { databases },
        text: databases.length === 0 ? 'No databases.' : databases.map(formatDatabase).join('\n'),
      };
    },
  },
  {
    path: ['database', 'create'],
    summary: 'Create a logical database (aliases are names, never file paths)',
    usage: 'platform database create <alias> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [alias, ...extra] = context.positionals;
      if (alias === undefined || extra.length > 0) {
        throw new UsageError('usage: platform database create <alias>');
      }
      const ws = workspaceOf(context);
      const { database } = await adminCall<{ database: DatabaseView }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/databases',
        { alias },
      );
      return { data: { database }, text: `Created ${formatDatabase(database)}` };
    },
  },
  {
    path: ['database', 'info'],
    summary: 'Show one logical database',
    usage: 'platform database info <alias> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [alias, ...extra] = context.positionals;
      if (alias === undefined || extra.length > 0) {
        throw new UsageError('usage: platform database info <alias>');
      }
      const ws = workspaceOf(context);
      const { database } = await adminCall<{ database: DatabaseView }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/databases/info',
        { alias },
      );
      return { data: { database }, text: formatDatabase(database) };
    },
  },
  {
    path: ['database', 'backup'],
    summary: 'Back up one database, or (without an alias) the whole workspace consistently',
    usage: 'platform database backup [alias] [--workspace <dir>] [--json]',
    run: async (context) => {
      const [alias, ...extra] = context.positionals;
      if (extra.length > 0) throw new UsageError('usage: platform database backup [alias]');
      const ws = workspaceOf(context);
      const data = await adminCall<{ kind: string; destination: string }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/databases/backup',
        alias === undefined ? {} : { alias },
      );
      return { data, text: `Backed up (${data.kind}) to ${data.destination}` };
    },
  },
  {
    path: ['database', 'seed'],
    summary: 'Seed a logical database from a mock/sample fixture JSON (never claims anonymization)',
    usage:
      'platform database seed <alias> --fixture <file.json> [--mode mock|sample|snapshot] [--workspace <dir>] [--json]',
    options: {
      fixture: { type: 'string' },
      mode: { type: 'string' },
    },
    run: async (context) => {
      const [alias, ...extra] = context.positionals;
      if (alias === undefined || extra.length > 0) {
        throw new UsageError(
          'usage: platform database seed <alias> --fixture <file.json> [--mode mock|sample|snapshot]',
        );
      }
      const fixture = context.values['fixture'];
      if (typeof fixture !== 'string') throw new UsageError('--fixture <file.json> is required');
      const modeRaw = context.values['mode'];
      const mode =
        modeRaw === undefined
          ? undefined
          : modeRaw === 'mock' || modeRaw === 'sample' || modeRaw === 'snapshot'
            ? modeRaw
            : (() => {
                throw new UsageError('--mode must be mock|sample|snapshot');
              })();
      const ws = workspaceOf(context);
      // Prefer offline open so seed works without a running runner.
      const { openControlDb } = await import('@meitheal/adapter-sqlite');
      const { seedDatabaseFromFixture } = await import('../data/database-seed.js');
      const opened = openControlDb(ws.paths.controlDb);
      try {
        const report = await seedDatabaseFromFixture({
          controlDb: opened.db,
          paths: ws.paths,
          alias,
          fixturePath: resolve(context.io.cwd(), fixture),
          ...(mode !== undefined ? { mode } : {}),
        });
        return {
          data: report,
          text: [
            `Seeded ${report.database} (mode=${report.mode}, anonymizationClaim=false)`,
            ...report.tables.map(
              (t) =>
                `  ${t.name}: inserted=${t.inserted}` +
                (t.missingRelations.length ? ` missingRelations=${t.missingRelations.length}` : ''),
            ),
            ...report.notes.map((n) => `  note: ${n}`),
          ].join('\n'),
        };
      } finally {
        opened.db.close();
      }
    },
  },
];
