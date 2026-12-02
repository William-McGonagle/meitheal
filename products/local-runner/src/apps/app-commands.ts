import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  approveTrust,
  buildArtifact,
  checkProjectGenerated,
  compileApp,
  CompilerError,
  extractManifest,
  generateProjectTypes,
  PORTABILITY_RULES,
  resolveProject,
  verifyArtifact,
  type CompilerDiagnostic,
  type ProjectLayout,
} from '@meitheal/compiler';
import { PlatformError } from '@meitheal/contracts';
import { validateManifest, type AppManifest } from '@meitheal/manifest';
import type { SchemaIR } from '@meitheal/schema';
import { readWorkspace, resolveWorkspaceRoot } from '@meitheal/adapter-local';
import {
  EXIT_FAILED,
  UsageError,
  type CommandContext,
  type CommandDefinition,
} from '../cli/cli.js';
import { addResource, resolveProjectAppId } from './app-add-resource.js';
import { assertSafeProjectDirectory, resolveSdkSource, scaffoldApp } from './app-scaffold.js';
import { LINK_TRUST_NOTICE, linkApp, listLinkedApps, unlinkApp } from './linked-apps.js';

function projectDirOf(context: CommandContext, positionalIndex = 0): string {
  const arg = context.positionals[positionalIndex];
  const raw = arg ?? '.';
  return assertSafeProjectDirectory(raw, context.io.cwd());
}

function requireTrust(context: CommandContext): void {
  if (context.values['trust'] !== true) {
    throw new UsageError(
      'explicit --trust is required to execute app.ts for manifest extraction (never implicit)',
    );
  }
}

function printTrustNotice(context: CommandContext, project: ProjectLayout): void {
  // Always surface on stderr (including --json) so agents/humans see what will execute.
  context.io.stderr(
    `Trust: will execute ${project.appEntry} in a child process to extract the manifest.\n` +
      'No package-manager lifecycle scripts run. Secrets are not supplied to the child.\n',
  );
}

async function extractWithTrust(
  context: CommandContext,
  project: ProjectLayout,
  reason: string,
): Promise<{
  manifest: AppManifest;
  schemas: readonly SchemaIR[];
  workflows: Awaited<ReturnType<typeof extractManifest>>['workflows'];
  diagnostics: readonly CompilerDiagnostic[];
}> {
  requireTrust(context);
  printTrustNotice(context, project);
  const trusted = await approveTrust({ projectDir: project.rootDir, reason });
  const extracted = await extractManifest(project, { trusted, timeoutMs: 60_000 });
  return {
    manifest: extracted.manifest,
    schemas: extracted.schemas,
    workflows: extracted.workflows,
    diagnostics: extracted.diagnostics,
  };
}

function formatDiagnostics(diags: readonly CompilerDiagnostic[]): string {
  if (diags.length === 0) return 'No diagnostics.';
  return diags
    .map((d) => {
      const loc =
        d.file !== undefined
          ? `${d.file}${d.line !== undefined ? `:${d.line}` : ''}${d.column !== undefined ? `:${d.column}` : ''} `
          : '';
      return `${d.severity.toUpperCase()} ${d.code}${d.ruleId ? ` (${d.ruleId})` : ''}: ${loc}${d.message}`;
    })
    .join('\n');
}

function collectPortabilityHints(): string {
  return Object.values(PORTABILITY_RULES).join(', ');
}

export const appCommands: readonly CommandDefinition[] = [
  {
    path: ['app', 'link'],
    summary:
      'Link a trusted local source project for `platform dev` (NOT an immutable installed release)',
    usage: 'platform app link <path> --trust [--id <appId>] [--workspace <dir>] [--json]',
    options: {
      trust: { type: 'boolean', default: false },
      id: { type: 'string' },
    },
    run: (context) => {
      const [dir, ...extra] = context.positionals;
      if (dir === undefined || extra.length > 0) {
        throw new UsageError('usage: platform app link <path> --trust [--id <appId>]');
      }
      if (context.values['trust'] !== true) {
        throw new UsageError(`explicit --trust is required. ${LINK_TRUST_NOTICE}`);
      }
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const ws = readWorkspace(root);
      const sourceDir = assertSafeProjectDirectory(dir, context.io.cwd());
      const idFlag = context.values['id'];
      context.io.stderr(`${LINK_TRUST_NOTICE}\n`);
      const result = linkApp({
        paths: ws.paths,
        sourceDir,
        trust: true,
        ...(typeof idFlag === 'string' ? { appId: idFlag } : {}),
      });
      return {
        data: {
          appId: result.record.appId,
          sourceDir: result.record.sourceDir,
          relativePath: result.record.relativePath,
          trusted: result.record.trusted,
          created: result.created,
          immutableInstallEquivalent: false,
          trustNotice: result.trustNotice,
        },
        text: [
          `${result.created ? 'Linked' : 'Updated link for'} ${result.record.appId}`,
          `  source:  ${result.record.sourceDir}`,
          '  kind:    linked source (NOT an immutable installed release)',
          '  next:    platform types / platform app build / platform dev',
        ].join('\n'),
      };
    },
  },
  {
    path: ['app', 'unlink'],
    summary: 'Unlink a previously linked source project (does not uninstall releases)',
    usage: 'platform app unlink <appId|path> [--workspace <dir>] [--json]',
    run: (context) => {
      const [target, ...extra] = context.positionals;
      if (target === undefined || extra.length > 0) {
        throw new UsageError('usage: platform app unlink <appId|path>');
      }
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const ws = readWorkspace(root);
      const removed = unlinkApp(ws.paths, target);
      return {
        data: { appId: removed.appId, sourceDir: removed.sourceDir },
        text: `Unlinked ${removed.appId} (${removed.sourceDir}). Installed releases are unchanged.`,
      };
    },
  },
  {
    path: ['app', 'links'],
    summary: 'List linked source projects for this workspace',
    usage: 'platform app links [--workspace <dir>] [--json]',
    run: (context) => {
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const ws = readWorkspace(root);
      const apps = listLinkedApps(ws.paths);
      return {
        data: { apps, note: 'Linked source is not equivalent to an immutable installed release.' },
        text:
          apps.length === 0
            ? 'No linked apps.'
            : apps
                .map(
                  (a) =>
                    `${a.appId}  ${a.sourceDir}  trusted=${a.trusted}  (linked source ≠ install)`,
                )
                .join('\n'),
      };
    },
  },
  {
    path: ['app', 'create'],
    summary:
      'Scaffold a new application project (pinned SDK; never runs a package manager). Optional --link --trust registers it for platform dev.',
    usage:
      'platform app create <id> [--directory <dir>] [--name <display name>] [--sdk-source <path|registry|packs>] [--link --trust] [--workspace <dir>] [--json]',
    options: {
      directory: { type: 'string', short: 'd' },
      name: { type: 'string' },
      'sdk-source': { type: 'string' },
      link: { type: 'boolean', default: false },
      trust: { type: 'boolean', default: false },
    },
    run: (context) => {
      const [id, ...extra] = context.positionals;
      if (id === undefined || extra.length > 0) {
        throw new UsageError(
          'usage: platform app create <id> [--directory <dir>] [--name <name>] [--link --trust]',
        );
      }
      const dirFlag = context.values['directory'];
      const nameFlag = context.values['name'];
      const sdkFlag = context.values['sdk-source'];
      const wantLink = context.values['link'] === true;
      if (wantLink && context.values['trust'] !== true) {
        throw new UsageError(`--link requires explicit --trust. ${LINK_TRUST_NOTICE}`);
      }
      const directory = assertSafeProjectDirectory(
        typeof dirFlag === 'string' ? dirFlag : id,
        context.io.cwd(),
      );
      const sdkSource = resolveSdkSource(
        typeof sdkFlag === 'string' ? sdkFlag : undefined,
        context.io.cwd(),
      );
      const result = scaffoldApp({
        appId: id,
        directory,
        name: typeof nameFlag === 'string' ? nameFlag : id,
        sdkSource,
      });
      let linked:
        { appId: string; sourceDir: string; created: boolean; trustNotice: string } | undefined;
      if (wantLink) {
        const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
        const ws = readWorkspace(root);
        context.io.stderr(`${LINK_TRUST_NOTICE}\n`);
        const linkResult = linkApp({
          paths: ws.paths,
          sourceDir: result.root,
          trust: true,
          appId: result.appId,
        });
        linked = {
          appId: linkResult.record.appId,
          sourceDir: linkResult.record.sourceDir,
          created: linkResult.created,
          trustNotice: linkResult.trustNotice,
        };
      }
      return {
        data: {
          root: result.root,
          appId: result.appId,
          name: result.name,
          sdkSource: result.sdkSource,
          files: result.files,
          ...(linked !== undefined ? { linked } : {}),
        },
        text: [
          `Created app ${result.appId} at ${result.root}`,
          `  sdk-source: ${result.sdkSource.kind}${result.sdkSource.path ? ` (${result.sdkSource.path})` : ''}`,
          `  files: ${result.files.length}`,
          ...(linked !== undefined
            ? [
                `  linked:  ${linked.appId} (source ≠ install; watched after trust)`,
                'Next: install deps (pnpm/npm), then `platform types` / `platform dev`.',
              ]
            : [
                'Next: install dependencies (pnpm/npm), then `platform app types --trust` and `platform app validate --trust`.',
                'Tip: `platform app create <id> --link --trust` scaffolds and links in one step.',
              ]),
        ].join('\n'),
      };
    },
  },
  {
    path: ['app', 'add', 'resource'],
    summary:
      'Generate a CRUD vertical slice (schema + list/get/create + pages + optional API routes). Discovery picks them up — no app.ts edits.',
    usage:
      'platform app add resource <name> [dir] [--app <id>] [--database <alias>] [--fields a,b] [--no-api] [--json]',
    options: {
      app: { type: 'string' },
      database: { type: 'string' },
      fields: { type: 'string' },
      'no-api': { type: 'boolean', default: false },
    },
    run: (context) => {
      const [name, dirArg, ...extra] = context.positionals;
      if (name === undefined || extra.length > 0) {
        throw new UsageError(
          'usage: platform app add resource <name> [dir] [--app <id>] [--database <alias>] [--fields a,b]',
        );
      }
      const projectDir = assertSafeProjectDirectory(dirArg ?? '.', context.io.cwd());
      const appFlag = context.values['app'];
      const dbFlag = context.values['database'];
      const fieldsRaw = context.values['fields'];
      const fields =
        typeof fieldsRaw === 'string'
          ? fieldsRaw
              .split(',')
              .map((f) => f.trim())
              .filter((f) => f.length > 0)
          : [];
      const appId = resolveProjectAppId(
        projectDir,
        typeof appFlag === 'string' ? appFlag : undefined,
      );
      const result = addResource({
        projectDir,
        appId,
        name,
        ...(typeof dbFlag === 'string' ? { database: dbFlag } : {}),
        ...(fields.length > 0 ? { fields } : {}),
        api: context.values['no-api'] !== true,
      });
      return {
        data: {
          appId,
          resource: result.resource,
          plural: result.plural,
          files: result.files,
        },
        text: [
          `Added resource "${result.resource}" (plural: ${result.plural})`,
          ...result.files.map((f) => `  + ${f}`),
          'Next: ensure the database alias exists, then `platform app types --trust` and rebuild/link.',
          `API (if generated): GET/POST /api/apps/${appId}/v1/${result.plural} with a control-plane API key.`,
        ].join('\n'),
      };
    },
  },
  {
    path: ['app', 'types'],
    summary: 'Regenerate or check generated/platform types from lock + manifest',
    usage: 'platform app types [dir] [--trust] [--check] [--json]',
    options: {
      trust: { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
    },
    run: async (context) => {
      if (context.positionals.length > 1) {
        throw new UsageError('usage: platform app types [dir] [--trust] [--check]');
      }
      const dir = projectDirOf(context);
      const project = resolveProject(dir);
      const extracted = await extractWithTrust(context, project, 'platform app types');
      const checkOnly = context.values['check'] === true;

      if (checkOnly) {
        const checked = await checkProjectGenerated(project, {
          manifest: extracted.manifest,
          schemas: extracted.schemas,
        });
        if (!checked.ok) {
          return {
            data: {
              ok: false,
              stale: true,
              reason: checked.reason,
              inputsDigest: checked.inputsDigest,
            },
            text: `Generated types are STALE.\n${checked.reason ?? ''}\nRun: platform app types --trust`,
            exitCode: EXIT_FAILED,
          };
        }
        return {
          data: { ok: true, stale: false, inputsDigest: checked.inputsDigest },
          text: `Generated types are up to date (inputsDigest ${checked.inputsDigest}).`,
        };
      }

      const gen = await generateProjectTypes(project, {
        manifest: extracted.manifest,
        schemas: extracted.schemas,
      });
      return {
        data: {
          ok: true,
          dir: gen.dir,
          files: gen.files.map((f) => f.path),
          inputsDigest: gen.inputsDigest,
          typegenInputsDigest: gen.typegenInputsDigest,
          lockDigest: gen.lockDigest,
        },
        text: [
          `Generated ${gen.files.length} file(s) under ${gen.dir}`,
          `  inputsDigest: ${gen.inputsDigest}`,
          ...(gen.lockDigest !== undefined ? [`  lockDigest:    ${gen.lockDigest}`] : []),
        ].join('\n'),
      };
    },
  },
  {
    path: ['app', 'validate'],
    summary: 'Validate layout, manifest, types freshness, typecheck and portability (no artifact)',
    usage: 'platform app validate [dir] [--trust] [--json]',
    options: {
      trust: { type: 'boolean', default: false },
    },
    run: async (context) => {
      if (context.positionals.length > 1) {
        throw new UsageError('usage: platform app validate [dir] [--trust]');
      }
      const dir = projectDirOf(context);
      const diagnostics: CompilerDiagnostic[] = [];
      let project: ProjectLayout;
      try {
        project = resolveProject(dir);
      } catch (error) {
        if (error instanceof CompilerError) {
          return {
            data: { ok: false, diagnostics: error.diagnostics },
            text: formatDiagnostics(error.diagnostics),
            exitCode: EXIT_FAILED,
          };
        }
        throw error;
      }

      const extracted = await extractWithTrust(context, project, 'platform app validate');
      diagnostics.push(...extracted.diagnostics);

      const validation = validateManifest(extracted.manifest);
      if (!validation.ok) {
        for (const d of validation.diagnostics) {
          diagnostics.push({
            severity: d.severity === 'warning' ? 'warning' : 'error',
            code: d.code,
            message: d.message,
            file: d.path,
          });
        }
      }

      const genCheck = await checkProjectGenerated(project, {
        manifest: extracted.manifest,
        schemas: extracted.schemas,
      });
      if (!genCheck.ok) {
        diagnostics.push({
          severity: 'error',
          code: 'GENERATED_STALE',
          message: genCheck.reason ?? 'generated types are stale',
          ruleId: 'GENERATED_STALE',
        });
      }

      // Typecheck + portability without writing an artifact: reuse compileApp to a temp outDir.
      const compileOut = join(project.rootDir, '.platform', 'validate-build');
      try {
        const compiled = await compileApp(project, {
          manifest: extracted.manifest,
          schemas: extracted.schemas,
          outDir: compileOut,
          skipGeneratedCheck: true, // already checked above; report alongside other diags
        });
        diagnostics.push(...compiled.diagnostics);
      } catch (error) {
        if (error instanceof CompilerError) {
          diagnostics.push(...error.diagnostics);
        } else {
          throw error;
        }
      } finally {
        rmSync(compileOut, { recursive: true, force: true });
      }

      const errors = diagnostics.filter((d) => d.severity === 'error');
      const ok = errors.length === 0;
      return {
        data: {
          ok,
          appId: extracted.manifest.id,
          version: extracted.manifest.version,
          diagnostics,
          generatedOk: genCheck.ok,
          inputsDigest: genCheck.inputsDigest,
          portabilityRules: collectPortabilityHints(),
        },
        text: [
          ok
            ? `Validation OK for ${extracted.manifest.id}@${extracted.manifest.version}`
            : `Validation FAILED for ${extracted.manifest.id}@${extracted.manifest.version}`,
          formatDiagnostics(diagnostics),
        ].join('\n'),
        exitCode: ok ? 0 : EXIT_FAILED,
      };
    },
  },
  {
    path: ['app', 'build'],
    summary: 'Build an immutable content-addressed artifact (refuses stale generated types)',
    usage: 'platform app build [dir] [--out <dir>] [--trust] [--json]',
    options: {
      out: { type: 'string' },
      trust: { type: 'boolean', default: false },
    },
    run: async (context) => {
      if (context.positionals.length > 1) {
        throw new UsageError('usage: platform app build [dir] [--out <dir>] [--trust]');
      }
      const dir = projectDirOf(context);
      const project = resolveProject(dir);
      const extracted = await extractWithTrust(context, project, 'platform app build');

      const genCheck = await checkProjectGenerated(project, {
        manifest: extracted.manifest,
        schemas: extracted.schemas,
      });
      if (!genCheck.ok) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          `generated types are stale — run platform app types --trust first: ${genCheck.reason ?? ''}`,
        );
      }

      const compileOut = join(project.rootDir, '.platform', 'compile');
      mkdirSync(compileOut, { recursive: true });
      const compiled = await compileApp(project, {
        manifest: extracted.manifest,
        schemas: extracted.schemas,
        outDir: compileOut,
      });

      const outFlag = context.values['out'];
      const staging = join(project.rootDir, '.platform-build', '.staging');
      rmSync(staging, { recursive: true, force: true });
      const desc = await buildArtifact({
        project,
        manifest: extracted.manifest,
        compile: compiled,
        outDir: staging,
        schemas: extracted.schemas,
        workflows: extracted.workflows,
        ...(genCheck.inputsDigest !== undefined
          ? { typegenInputsDigest: genCheck.inputsDigest }
          : {}),
      });

      const finalDir =
        typeof outFlag === 'string'
          ? assertSafeProjectDirectory(outFlag, context.io.cwd())
          : join(project.rootDir, '.platform-build', desc.digest.replace(':', '-'));

      mkdirSync(join(project.rootDir, '.platform-build'), { recursive: true });
      if (existsSync(finalDir)) {
        // Immutability: buildArtifact already refused mismatched digests when writing staging;
        // replace identical or move into place.
        rmSync(finalDir, { recursive: true, force: true });
      }
      renameSync(staging, finalDir);

      const files = desc.artifact.files.map((f) => ({
        path: f.path,
        size: f.size,
        sha256: f.sha256,
        role: f.role,
      }));
      return {
        data: {
          ok: true,
          digest: desc.digest,
          dir: finalDir,
          files,
          manifestId: extracted.manifest.id,
          manifestVersion: extracted.manifest.version,
        },
        text: [
          `Built artifact ${desc.digest}`,
          `  dir: ${finalDir}`,
          `  app: ${extracted.manifest.id}@${extracted.manifest.version}`,
          '  files:',
          ...files.map((f) => `    ${f.path}  ${f.size} B  ${f.role}`),
        ].join('\n'),
      };
    },
  },
  {
    path: ['app', 'inspect'],
    summary: 'Verify an artifact directory and print a manifest summary (no code execution)',
    usage: 'platform app inspect <artifact-dir> [--json]',
    run: async (context) => {
      const [arg, ...extra] = context.positionals;
      if (arg === undefined || extra.length > 0) {
        throw new UsageError('usage: platform app inspect <artifact-dir>');
      }
      const dir = assertSafeProjectDirectory(arg, context.io.cwd());
      if (!existsSync(dir) || !statSync(dir).isDirectory()) {
        throw new PlatformError('NOT_FOUND', `artifact directory not found: ${dir}`);
      }
      const verified = await verifyArtifact(dir);
      const artifactPath = join(dir, 'artifact.json');
      let summary: {
        id?: string;
        version?: string;
        sdk?: string;
        functions?: number;
        schemas?: number;
        digest?: string;
      } = {};
      if (existsSync(artifactPath)) {
        try {
          const raw = JSON.parse(readFileSync(artifactPath, 'utf8')) as {
            manifest?: AppManifest;
            sdk?: string;
          };
          const next: typeof summary = { digest: verified.digest };
          if (raw.manifest?.id !== undefined) next.id = raw.manifest.id;
          if (raw.manifest?.version !== undefined) next.version = raw.manifest.version;
          const sdk = raw.sdk ?? raw.manifest?.sdk;
          if (sdk !== undefined) next.sdk = sdk;
          if (raw.manifest?.provides.functions !== undefined) {
            next.functions = raw.manifest.provides.functions.length;
          }
          if (raw.manifest?.provides.schemas !== undefined) {
            next.schemas = raw.manifest.provides.schemas.length;
          }
          summary = next;
        } catch {
          summary = { digest: verified.digest };
        }
      }
      if (!verified.ok) {
        return {
          data: { ok: false, errors: verified.errors, summary },
          text: [`Artifact INVALID`, ...verified.errors.map((e) => `  - ${e}`)].join('\n'),
          exitCode: EXIT_FAILED,
        };
      }
      return {
        data: { ok: true, digest: verified.digest, summary },
        text: [
          `Artifact OK  ${verified.digest}`,
          `  app:       ${summary.id ?? '?'}@${summary.version ?? '?'}`,
          `  sdk:       ${summary.sdk ?? '?'}`,
          `  functions: ${summary.functions ?? 0}`,
          `  schemas:   ${summary.schemas ?? 0}`,
        ].join('\n'),
      };
    },
  },
];

/** Resolve a project directory without workspace discovery (exported for tests). */
export function resolveAppProjectDir(cwd: string, dir = '.'): string {
  return assertSafeProjectDirectory(dir, cwd);
}
