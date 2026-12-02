import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { PlatformError } from '@meitheal/contracts';
import { readWorkspace, resolveWorkspaceRoot } from '@meitheal/adapter-local';
import type { ManifestGrantRequest } from '@meitheal/manifest';
import { adminCall } from '../runtime/admin-client.js';
import { UsageError, type CommandContext, type CommandDefinition } from '../cli/cli.js';

function workspaceOf(context: CommandContext) {
  return readWorkspace(
    resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() }),
  );
}

function parseGrantList(raw: string): ManifestGrantRequest[] {
  // Format: resource:op[+op][,resource:op...]
  const grants: ManifestGrantRequest[] = [];
  for (const part of raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const colon = part.indexOf(':');
    if (colon <= 0) {
      throw new UsageError(
        `invalid grant "${part}"; expected resource:op[+op] (e.g. db/notes/table/tbl_note:read+create)`,
      );
    }
    const resource = part.slice(0, colon);
    const ops = part
      .slice(colon + 1)
      .split('+')
      .map((o) => o.trim())
      .filter(Boolean);
    if (ops.length === 0) throw new UsageError(`grant "${part}" has no operations`);
    grants.push({
      resource,
      operations: ops as ManifestGrantRequest['operations'],
    });
  }
  return grants;
}

function parseConfigFlags(context: CommandContext): Record<string, string> {
  const out: Record<string, string> = {};
  const file = context.values['config-file'];
  if (typeof file === 'string') {
    const path = resolve(context.io.cwd(), file);
    let text: string;
    try {
      if (statSync(path).size > 64 * 1024) {
        throw new PlatformError('VALIDATION_FAILED', 'Config file is too large');
      }
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if (error instanceof PlatformError) throw error;
      throw new PlatformError('NOT_FOUND', `Cannot read config file ${file}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PlatformError('VALIDATION_FAILED', `${file} is not valid JSON`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new PlatformError('VALIDATION_FAILED', 'Config file must be a JSON object');
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== 'string') {
        throw new PlatformError('VALIDATION_FAILED', `Config key "${k}" must be a string`);
      }
      out[k] = v;
    }
  }
  const raw = context.values['config'];
  if (typeof raw === 'string' && raw.length > 0) {
    // Comma-separated k=v pairs (values must not contain commas).
    for (const entry of raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)) {
      const eq = entry.indexOf('=');
      if (eq <= 0) throw new UsageError(`--config expects k=v[,k=v...], got "${entry}"`);
      out[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
  }
  return out;
}

function resolveApproval(
  context: CommandContext,
  plan: {
    grants: readonly {
      resource: string;
      operations: readonly string[];
      fields?: readonly string[] | null;
      needsApproval: boolean;
    }[];
  },
): ManifestGrantRequest[] {
  const needing = plan.grants.filter((g) => g.needsApproval);
  if (needing.length === 0) return [];

  if (context.values['approve-all-requested-grants'] === true) {
    return needing.map((g) => {
      const r: ManifestGrantRequest = {
        resource: g.resource,
        operations: g.operations as ManifestGrantRequest['operations'],
      };
      return g.fields !== undefined ? { ...r, fields: g.fields } : r;
    });
  }

  const yes = context.values['yes-grants'];
  if (typeof yes === 'string' && yes.length > 0) {
    return parseGrantList(yes);
  }

  throw new UsageError(
    'This plan requests grants. Re-run with --plan to review, then apply with ' +
      '--yes-grants resource:op[+op],... or --approve-all-requested-grants (never silent).',
  );
}

type SchemaApproval = {
  readonly schemaId: string;
  readonly toVersion: string;
  readonly databaseAlias: string;
};

function parseSchemaApprovalList(raw: string): SchemaApproval[] {
  // Format: schemaId@version@databaseAlias[,...]
  const out: SchemaApproval[] = [];
  for (const part of raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const pieces = part.split('@');
    if (pieces.length !== 3 || pieces.some((p) => p.length === 0)) {
      throw new UsageError(
        `invalid schema approval "${part}"; expected schemaId@version@databaseAlias`,
      );
    }
    out.push({ schemaId: pieces[0]!, toVersion: pieces[1]!, databaseAlias: pieces[2]! });
  }
  return out;
}

/** Schema approvals are independent of grant approvals (04.06). */
function resolveSchemaApproval(
  context: CommandContext,
  plan: {
    schemaDeployments: readonly {
      schemaId: string;
      toVersion: string;
      databaseAlias: string;
      needsApproval?: boolean;
      blocked?: boolean;
    }[];
  },
): SchemaApproval[] {
  const needing = plan.schemaDeployments.filter(
    (d) => d.needsApproval === true && d.blocked !== true,
  );
  if (needing.length === 0) return [];

  if (context.values['approve-all-proposed-schemas'] === true) {
    return needing.map((d) => ({
      schemaId: d.schemaId,
      toVersion: d.toVersion,
      databaseAlias: d.databaseAlias,
    }));
  }

  const yes = context.values['yes-schemas'];
  if (typeof yes === 'string' && yes.length > 0) {
    return parseSchemaApprovalList(yes);
  }

  throw new UsageError(
    'This plan proposes schema changes. Re-run with --plan to review, then apply with ' +
      '--yes-schemas schemaId@version@database[,...] or --approve-all-proposed-schemas ' +
      '(independent of grant approval; never silent).',
  );
}

function formatPlan(plan: {
  kind: string;
  appId: string;
  version: string;
  digest: string;
  artifactDigest: string;
  grants: readonly {
    resource: string;
    operations: readonly string[];
    needsApproval: boolean;
  }[];
  schemaDeployments: readonly {
    schemaId: string;
    toVersion: string;
    databaseAlias: string;
    classification: string;
    needsApproval?: boolean;
  }[];
  requiredMigrations: readonly unknown[];
  resolvedDependencies: readonly { kind: string; id: string; version: string }[];
  configuration: readonly { key: string; secret: boolean; required: boolean }[];
  capabilities: readonly { id: string; status: string; supported: boolean }[];
  trust: { artifactDigest: string; planDigest?: string };
}): string {
  const lines = [
    `Plan ${plan.kind} ${plan.appId}@${plan.version}`,
    `  plan digest:     ${plan.digest}`,
    `  artifact digest: ${plan.artifactDigest}`,
    `  trusted digest:  ${plan.trust.artifactDigest}`,
    '  grants:',
    ...(plan.grants.length === 0
      ? ['    (none)']
      : plan.grants.map(
          (g) =>
            `    ${g.resource}  [${g.operations.join(', ')}]${g.needsApproval ? '  NEEDS APPROVAL' : ''}`,
        )),
    '  schemas (approval independent of grants):',
    ...(plan.schemaDeployments.length === 0
      ? ['    (none)']
      : plan.schemaDeployments.map(
          (s) =>
            `    ${s.schemaId}@${s.toVersion} → ${s.databaseAlias} (${s.classification})${s.needsApproval ? '  NEEDS APPROVAL' : ''}`,
        )),
    `  migrations: ${plan.requiredMigrations.length}`,
    '  dependencies:',
    ...(plan.resolvedDependencies.length === 0
      ? ['    (none)']
      : plan.resolvedDependencies.map((d) => `    ${d.kind} ${d.id}@${d.version}`)),
    '  configuration:',
    ...(plan.configuration.length === 0
      ? ['    (none)']
      : plan.configuration.map(
          (c) => `    ${c.key}${c.secret ? ' (secret)' : ''}${c.required ? ' required' : ''}`,
        )),
    '  capabilities:',
    ...(plan.capabilities.length === 0
      ? ['    (none)']
      : plan.capabilities.map(
          (c) => `    ${c.id}: ${c.status}${c.supported ? '' : ' (unsupported)'}`,
        )),
  ];
  return lines.join('\n');
}

type PlanPayload = {
  ok: boolean;
  plan: Parameters<typeof formatPlan>[0] | null;
  diagnostics: Array<{ code: string; message: string; severity: string }>;
};

async function importAndPlan(
  context: CommandContext,
  artifactDir: string,
  kind: 'install' | 'upgrade',
): Promise<{ digest: string; planResult: PlanPayload }> {
  const ws = workspaceOf(context);
  const abs = resolve(context.io.cwd(), artifactDir);
  const imported = await adminCall<{ digest: string; appId: string; version: string }>(
    ws.paths,
    ws.file.workspaceId,
    'POST',
    '/_admin/apps/import',
    { path: abs },
  );
  const planResult = await adminCall<PlanPayload>(
    ws.paths,
    ws.file.workspaceId,
    'POST',
    '/_admin/apps/plan',
    { kind, artifactDigest: imported.digest },
  );
  return { digest: imported.digest, planResult };
}

const installOptions = {
  plan: { type: 'boolean' as const, default: false },
  'yes-grants': { type: 'string' as const },
  'approve-all-requested-grants': { type: 'boolean' as const, default: false },
  'yes-schemas': { type: 'string' as const },
  'approve-all-proposed-schemas': { type: 'boolean' as const, default: false },
  config: { type: 'string' as const },
  'config-file': { type: 'string' as const },
};

export const appInstallCommands: readonly CommandDefinition[] = [
  {
    path: ['app', 'install'],
    summary: 'Import an artifact and install it into the active release (or --plan only)',
    usage:
      'platform app install <artifact-dir> [--plan] [--yes-grants r:op,... | --approve-all-requested-grants] [--yes-schemas id@ver@db,... | --approve-all-proposed-schemas] [--config k=v ...] [--config-file f.json] [--workspace <dir>] [--json]',
    options: installOptions,
    run: async (context) => {
      const [dir, ...extra] = context.positionals;
      if (dir === undefined || extra.length > 0) {
        throw new UsageError('usage: platform app install <artifact-dir>');
      }
      const { digest, planResult } = await importAndPlan(context, dir, 'install');
      if (!planResult.ok || !planResult.plan) {
        const msgs = planResult.diagnostics.map((d) => `${d.code}: ${d.message}`).join('\n');
        throw new PlatformError('CONFLICT', `Install plan blocked:\n${msgs}`);
      }
      if (context.values['plan'] === true) {
        return {
          data: { plan: planResult.plan, diagnostics: planResult.diagnostics, digest },
          text: formatPlan(planResult.plan),
        };
      }
      const approvedGrants = resolveApproval(context, planResult.plan);
      const approvedSchemas = resolveSchemaApproval(context, planResult.plan);
      const config = parseConfigFlags(context);
      const ws = workspaceOf(context);
      const applied = await adminCall<{
        releaseId: string;
        installationId: string;
        appId: string;
        version: string;
      }>(ws.paths, ws.file.workspaceId, 'POST', '/_admin/apps/apply', {
        kind: 'install',
        artifactDigest: digest,
        planDigest: planResult.plan.digest,
        approval: {
          approvedGrants,
          approvedSchemas,
          trustedArtifactDigest: digest,
          ...(Object.keys(config).length > 0 ? { config } : {}),
        },
      });
      return {
        data: applied,
        text: `Installed ${applied.appId}@${applied.version} (release ${applied.releaseId}).`,
      };
    },
  },
  {
    path: ['app', 'upgrade'],
    summary:
      'Import a new artifact version and upgrade an installed app (new grants need approval)',
    usage:
      'platform app upgrade <appId> <artifact-dir> [--plan] [--yes-grants r:op,... | --approve-all-requested-grants] [--yes-schemas id@ver@db,... | --approve-all-proposed-schemas] [--config k=v ...] [--config-file f.json] [--workspace <dir>] [--json]',
    options: installOptions,
    run: async (context) => {
      const [appId, dir, ...extra] = context.positionals;
      if (appId === undefined || dir === undefined || extra.length > 0) {
        throw new UsageError('usage: platform app upgrade <appId> <artifact-dir>');
      }
      const { digest, planResult } = await importAndPlan(context, dir, 'upgrade');
      if (planResult.plan && planResult.plan.appId !== appId) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          `Artifact is for app "${planResult.plan.appId}", not "${appId}"`,
        );
      }
      if (!planResult.ok || !planResult.plan) {
        const msgs = planResult.diagnostics.map((d) => `${d.code}: ${d.message}`).join('\n');
        throw new PlatformError('CONFLICT', `Upgrade plan blocked:\n${msgs}`);
      }
      if (context.values['plan'] === true) {
        return {
          data: { plan: planResult.plan, diagnostics: planResult.diagnostics, digest },
          text: formatPlan(planResult.plan),
        };
      }
      const approvedGrants = resolveApproval(context, planResult.plan);
      const approvedSchemas = resolveSchemaApproval(context, planResult.plan);
      const config = parseConfigFlags(context);
      const ws = workspaceOf(context);
      const applied = await adminCall<{
        releaseId: string;
        installationId: string;
        appId: string;
        version: string;
      }>(ws.paths, ws.file.workspaceId, 'POST', '/_admin/apps/apply', {
        kind: 'upgrade',
        artifactDigest: digest,
        planDigest: planResult.plan.digest,
        approval: {
          approvedGrants,
          approvedSchemas,
          trustedArtifactDigest: digest,
          ...(Object.keys(config).length > 0 ? { config } : {}),
        },
      });
      return {
        data: applied,
        text: `Upgraded ${applied.appId}@${applied.version} (release ${applied.releaseId}).`,
      };
    },
  },
  {
    path: ['app', 'list'],
    summary: 'List apps in the active release',
    usage: 'platform app list [--workspace <dir>] [--json]',
    run: async (context) => {
      const ws = workspaceOf(context);
      const data = await adminCall<{
        apps: Array<{ appId: string; version: string; status: string }>;
        activeReleaseId: string | null;
      }>(ws.paths, ws.file.workspaceId, 'GET', '/_admin/apps');
      return {
        data,
        text:
          data.apps.length === 0
            ? 'No apps installed.'
            : [
                ...(data.activeReleaseId ? [`Active release: ${data.activeReleaseId}`] : []),
                ...data.apps.map((a) => `${a.appId}@${a.version}  ${a.status}`),
              ].join('\n'),
      };
    },
  },
  {
    path: ['app', 'info'],
    summary: 'Show details for an installed app',
    usage: 'platform app info <appId> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [appId, ...extra] = context.positionals;
      if (appId === undefined || extra.length > 0) {
        throw new UsageError('usage: platform app info <appId>');
      }
      const ws = workspaceOf(context);
      const data = await adminCall<{
        app: {
          appId: string;
          version: string;
          status: string;
          artifactDigest: string;
          grantsApproved: unknown[];
          grantsRequested: unknown[];
          configuration: Record<string, unknown>;
          dependencies: unknown[];
          schemaBindings: unknown[];
        };
      }>(ws.paths, ws.file.workspaceId, 'GET', `/_admin/apps/info?id=${encodeURIComponent(appId)}`);
      const a = data.app;
      return {
        data,
        text: [
          `${a.appId}@${a.version}  ${a.status}`,
          `  artifact: ${a.artifactDigest}`,
          `  grants approved: ${a.grantsApproved.length}`,
          `  grants requested: ${a.grantsRequested.length}`,
          `  dependencies: ${a.dependencies.length}`,
          `  schema bindings: ${a.schemaBindings.length}`,
          '  Use the CLI to install/approve grants; the shell is read-only.',
        ].join('\n'),
      };
    },
  },
  {
    path: ['app', 'disable'],
    summary: 'Disable an installed app (revokes live grants; preserves data)',
    usage: 'platform app disable <appId> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [appId, ...extra] = context.positionals;
      if (appId === undefined || extra.length > 0) {
        throw new UsageError('usage: platform app disable <appId>');
      }
      const ws = workspaceOf(context);
      const data = await adminCall<{ releaseId: string; appId: string }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/apps/disable',
        { id: appId },
      );
      return { data, text: `Disabled ${data.appId} (release ${data.releaseId}).` };
    },
  },
  {
    path: ['app', 'enable'],
    summary: 'Re-enable a disabled app (restores approved grants from the release pin)',
    usage: 'platform app enable <appId> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [appId, ...extra] = context.positionals;
      if (appId === undefined || extra.length > 0) {
        throw new UsageError('usage: platform app enable <appId>');
      }
      const ws = workspaceOf(context);
      const data = await adminCall<{ releaseId: string; appId: string }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/apps/enable',
        { id: appId },
      );
      return { data, text: `Enabled ${data.appId} (release ${data.releaseId}).` };
    },
  },
  {
    path: ['app', 'uninstall'],
    summary: 'Remove an app from the active release (preserves all workspace data)',
    usage: 'platform app uninstall <appId> [--workspace <dir>] [--json]',
    run: async (context) => {
      const [appId, ...extra] = context.positionals;
      if (appId === undefined || extra.length > 0) {
        throw new UsageError('usage: platform app uninstall <appId>');
      }
      const ws = workspaceOf(context);
      const data = await adminCall<{ releaseId: string; appId: string }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/apps/uninstall',
        { id: appId },
      );
      return {
        data,
        text: `Uninstalled ${data.appId} (release ${data.releaseId}). Workspace data preserved; run "platform app cleanup" to delete app secrets.`,
      };
    },
  },
  {
    path: ['app', 'cleanup'],
    summary: 'Explicitly delete leftover app secrets after uninstall (audited; requires --confirm)',
    usage: 'platform app cleanup <appId> --confirm [--workspace <dir>] [--json]',
    options: { confirm: { type: 'boolean', default: false } },
    run: async (context) => {
      const [appId, ...extra] = context.positionals;
      if (appId === undefined || extra.length > 0) {
        throw new UsageError('usage: platform app cleanup <appId> --confirm');
      }
      if (context.values['confirm'] !== true) {
        throw new UsageError('--confirm is required for cleanup');
      }
      const ws = workspaceOf(context);
      const data = await adminCall<{ cleaned: string[] }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/apps/cleanup',
        { id: appId, confirm: true },
      );
      return {
        data,
        text:
          data.cleaned.length === 0
            ? `Nothing to clean for ${appId}.`
            : `Cleaned: ${data.cleaned.join(', ')}`,
      };
    },
  },
  {
    path: ['release', 'list'],
    summary: 'List immutable release snapshots',
    usage: 'platform release list [--workspace <dir>] [--json]',
    run: async (context) => {
      const ws = workspaceOf(context);
      const data = await adminCall<{
        activeReleaseId: string | null;
        releases: Array<{
          releaseId: string;
          digest: string;
          active: boolean;
          createdAt: string;
          apps: Array<{ appId: string; version: string }>;
        }>;
      }>(ws.paths, ws.file.workspaceId, 'GET', '/_admin/releases');
      return {
        data,
        text:
          data.releases.length === 0
            ? 'No releases.'
            : data.releases
                .map(
                  (r) =>
                    `${r.active ? '* ' : '  '}${r.releaseId}  ${r.digest.slice(0, 18)}…  apps=${r.apps.map((a) => `${a.appId}@${a.version}`).join(',') || '(none)'}`,
                )
                .join('\n'),
      };
    },
  },
  {
    path: ['release', 'plan'],
    summary: 'Preview a release rollback (compatibility check; no side effects)',
    usage: 'platform release plan --to <releaseId> [--workspace <dir>] [--json]',
    options: { to: { type: 'string' } },
    run: async (context) => {
      const to = context.values['to'];
      if (typeof to !== 'string') throw new UsageError('--to <releaseId> is required');
      const ws = workspaceOf(context);
      const data = await adminCall<{
        compatible: boolean;
        reasons: string[];
        from: string;
        to: string;
      }>(ws.paths, ws.file.workspaceId, 'POST', '/_admin/releases/plan', {
        kind: 'rollback',
        to,
      });
      return {
        data,
        text: data.compatible
          ? `Rollback ${data.from} → ${data.to} is compatible.`
          : `Rollback refused:\n${data.reasons.map((r) => `  - ${r}`).join('\n')}`,
      };
    },
  },
  {
    path: ['release', 'apply'],
    summary: 'Apply a release rollback to --to <releaseId>',
    usage: 'platform release apply --to <releaseId> [--workspace <dir>] [--json]',
    options: { to: { type: 'string' } },
    run: async (context) => {
      const to = context.values['to'];
      if (typeof to !== 'string') throw new UsageError('--to <releaseId> is required');
      const ws = workspaceOf(context);
      const data = await adminCall<{ releaseId: string; digest: string }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/releases/apply',
        { to },
      );
      return { data, text: `Active release is now ${data.releaseId}.` };
    },
  },
  {
    path: ['release', 'rollback'],
    summary: 'Roll back to a prior compatible release',
    usage: 'platform release rollback --to <releaseId> [--workspace <dir>] [--json]',
    options: { to: { type: 'string' } },
    run: async (context) => {
      const to = context.values['to'];
      if (typeof to !== 'string') throw new UsageError('--to <releaseId> is required');
      const ws = workspaceOf(context);
      const data = await adminCall<{ releaseId: string; digest: string }>(
        ws.paths,
        ws.file.workspaceId,
        'POST',
        '/_admin/releases/rollback',
        { to },
      );
      return { data, text: `Rolled back to ${data.releaseId}.` };
    },
  },
];
