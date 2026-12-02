/**
 * Shared helpers for Phase 09 function-execution tests.
 * Builds real compiler artifacts and installs them via createAppRegistry.
 */

import { cpSync, existsSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { newId, type Digest } from '@meitheal/contracts';
import {
  approveTrust,
  buildArtifact,
  compileApp,
  extractManifest,
  generateProjectTypes,
  resolveProject,
} from '@meitheal/compiler';
import { createAppRegistry, type AppRegistry } from '@meitheal/adapter-sqlite';
import type { DatabaseSync } from 'node:sqlite';
import {
  applyPlanToSnapshot,
  approvePlan,
  planInstall,
  type ReleaseSnapshot,
} from '@meitheal/registry';
import type { AppManifest, ManifestGrantRequest } from '@meitheal/manifest';
import { linkWorkspacePackages } from '../src/apps/app-scaffold.js';
import { MONOREPO_ROOT, TMP_ROOT, ensureTmpRoot } from './app-helpers.js';

export { TMP_ROOT, ensureTmpRoot, MONOREPO_ROOT };

let counter = 0;

export function makeTmpDir(name: string): string {
  ensureTmpRoot();
  counter += 1;
  const dir = join(TMP_ROOT, `exec-${name}-${process.pid}-${counter}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeAppProject(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'exec-fixture',
        version: '1.0.0',
        type: 'module',
        private: true,
        dependencies: {
          '@meitheal/manifest': 'workspace:*',
          '@meitheal/schema': 'workspace:*',
          '@meitheal/sdk': 'workspace:*',
          '@meitheal/ui': 'workspace:*',
          '@meitheal/ui-protocol': 'workspace:*',
          zod: '4.6.7',
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          exactOptionalPropertyTypes: true,
          noUncheckedIndexedAccess: true,
          verbatimModuleSyntax: true,
          types: [],
        },
        include: ['*.ts', 'functions/**/*.ts'],
      },
      null,
      2,
    ),
  );
  linkWorkspacePackages(dir, MONOREPO_ROOT);
  const zodLink = join(dir, 'node_modules', 'zod');
  const zodTarget = join(MONOREPO_ROOT, 'node_modules', 'zod');
  if (!existsSync(zodLink) && existsSync(zodTarget)) {
    mkdirSync(dirname(zodLink), { recursive: true });
    try {
      symlinkSync(zodTarget, zodLink, 'dir');
    } catch {
      /* ignore */
    }
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

export async function buildFixtureArtifact(
  projectDir: string,
  options: {
    /** Write `generated/platform/` first so backend sources may import the typed `create…Db` clients. */
    generateTypes?: boolean;
    /** Run the strict TypeScript typecheck + stale-generation check (default: skipped for speed). */
    typecheck?: boolean;
  } = {},
): Promise<{
  dir: string;
  digest: Digest;
  manifest: AppManifest;
}> {
  const project = resolveProject(projectDir);
  const trust = await approveTrust({
    projectDir: project.rootDir,
    reason: 'exec-test',
  });
  const extracted = await extractManifest(project, { trusted: trust });
  if (options.generateTypes === true) {
    await generateProjectTypes(project, {
      manifest: extracted.manifest,
      schemas: extracted.schemas,
    });
  }
  const compile = await compileApp(project, {
    manifest: extracted.manifest,
    schemas: extracted.schemas,
    skipTypecheck: options.typecheck !== true,
    skipGeneratedCheck: options.typecheck !== true,
  }).catch((error: unknown) => {
    const diagnostics = (
      error as { diagnostics?: ReadonlyArray<{ message: string; file?: string; line?: number }> }
    ).diagnostics;
    if (diagnostics && diagnostics.length > 0) {
      const detail = diagnostics
        .slice(0, 10)
        .map((d) => `${d.file ?? ''}:${d.line ?? ''} ${d.message}`)
        .join('\n');
      throw new Error(`${(error as Error).message}\n${detail}`, { cause: error });
    }
    throw error;
  });
  const outDir = join(projectDir, '.platform', 'artifact');
  rmSync(outDir, { recursive: true, force: true });
  const artifact = await buildArtifact({
    project,
    manifest: extracted.manifest,
    compile,
    outDir,
    schemas: extracted.schemas,
    workflows: extracted.workflows,
  });
  return {
    dir: artifact.dir,
    digest: artifact.digest as Digest,
    manifest: extracted.manifest,
  };
}

/** Place artifact under workspace store using the compiler digest as the path key. */
export function placeArtifact(
  control: DatabaseSync,
  artifactsRoot: string,
  artifactDir: string,
  digest: Digest,
): string {
  const hex = digest.slice('sha256:'.length);
  const target = join(artifactsRoot, hex);
  mkdirSync(artifactsRoot, { recursive: true });
  if (!existsSync(target)) {
    cpSync(artifactDir, target, { recursive: true });
  }
  control
    .prepare(
      `INSERT INTO artifacts (digest, relative_path, size_bytes, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(digest) DO NOTHING`,
    )
    .run(digest, hex, 1, new Date().toISOString());
  return target;
}

export async function activateApp(options: {
  reg: AppRegistry;
  manifest: AppManifest;
  artifactDigest: Digest;
  approvedGrants: readonly ManifestGrantRequest[];
  parent?: ReleaseSnapshot | null;
  priorManifests?: readonly AppManifest[];
}): Promise<{ snapshot: ReleaseSnapshot; installationId: string }> {
  const { reg, manifest, artifactDigest, approvedGrants } = options;
  const parent = options.parent ?? null;

  await reg.publishVersion({
    appId: manifest.id,
    version: manifest.version,
    artifactDigest,
    manifest,
  });
  const { installationId } = reg.ensureInstallation({
    appId: manifest.id,
    version: manifest.version,
    status: 'active',
  });
  reg.applyApprovedGrants({
    installationId,
    grants: [...approvedGrants],
    createdBy: 'usr_test',
  });

  const prior = options.priorManifests ?? [];
  const installed = parent
    ? parent.apps.map((a) => {
        const m =
          prior.find((p) => p.id === a.appId && p.version === a.version) ??
          reg.getVersion(a.appId, a.version)?.manifest;
        if (!m) throw new Error(`missing manifest for ${a.appId}@${a.version}`);
        return {
          appId: a.appId,
          version: a.version,
          artifactDigest: a.artifactDigest,
          manifest: m,
          grants: a.grantsApproved,
          installationId: reg.ensureInstallation({
            appId: a.appId,
            version: a.version,
            status: 'active',
          }).installationId,
          status: a.status,
        };
      })
    : [];

  const functionContracts = [
    ...prior.flatMap((m) =>
      m.provides.functions.map((f) => ({
        id: f.id,
        version: f.version,
        digest: f.inputDigest,
        providerAppId: m.id,
        providerVersion: m.version,
      })),
    ),
    ...manifest.provides.functions.map((f) => ({
      id: f.id,
      version: f.version,
      digest: f.inputDigest,
      providerAppId: manifest.id,
      providerVersion: manifest.version,
    })),
  ];

  const { plan, diagnostics } = await planInstall({
    candidate: manifest,
    artifactDigest,
    installed,
    available: {
      schemas: [],
      functions: functionContracts,
      events: [],
      interfaces: [],
      apps: [],
    },
    workspace: {
      runtimeCapabilities: [
        { id: 'db', status: 'available', protocolVersion: '1.0.0' },
        { id: 'auth', status: 'available', protocolVersion: '1.0.0' },
        { id: 'apps', status: 'available', protocolVersion: '1.0.0' },
        { id: 'config', status: 'available', protocolVersion: '1.0.0' },
        { id: 'log', status: 'available', protocolVersion: '1.0.0' },
        { id: 'events', status: 'available', protocolVersion: '1.0.0' },
        { id: 'storage', status: 'available', protocolVersion: '1.0.0' },
        { id: 'files', status: 'available', protocolVersion: '1.0.0' },
        { id: 'cache', status: 'available', protocolVersion: '1.0.0' },
        { id: 'realtime', status: 'available', protocolVersion: '1.0.0' },
        { id: 'notifications', status: 'available', protocolVersion: '1.0.0' },
        { id: 'users', status: 'available', protocolVersion: '1.0.0' },
        { id: 'permissions', status: 'available', protocolVersion: '1.0.0' },
        { id: 'email', status: 'simulated', protocolVersion: '1.0.0' },
        { id: 'ai', status: 'simulated', protocolVersion: '1.0.0' },
        { id: 'http', status: 'simulated', protocolVersion: '1.0.0' },
        { id: 'connections', status: 'simulated', protocolVersion: '1.0.0' },
        { id: 'workflows', status: 'available', protocolVersion: '1.0.0' },
      ],
      sdkVersion: '0.0.0',
      schemaCatalog: [],
    },
  });
  if (!plan) {
    throw new Error(`planInstall failed: ${diagnostics.map((d) => d.message).join('; ')}`);
  }
  const approved = approvePlan(plan, {
    planDigest: plan.digest,
    artifactDigest,
    approvedGrants: [...approvedGrants],
    approvedSchemas: plan.schemaDeployments
      .filter((d) => d.needsApproval && !d.blocked)
      .map((d) => ({
        schemaId: d.schemaId,
        toVersion: d.toVersion,
        databaseAlias: d.databaseAlias,
      })),
    approvedBy: 'usr_test',
    approvedAt: new Date().toISOString(),
  });
  const releaseId = newId('rel');
  const snapshot = await applyPlanToSnapshot({
    releaseId,
    active: parent,
    approved,
    createdAt: new Date().toISOString(),
  });
  reg.saveRelease(snapshot);
  const journal = reg.beginActivation({
    releaseId: snapshot.releaseId,
    fromReleaseId: parent?.releaseId ?? null,
    planDigest: snapshot.planDigest,
  });
  reg.transitionJournal(journal.id, 'migrating');
  reg.transitionJournal(journal.id, 'verified');
  reg.activateRelease(snapshot.releaseId, {
    expectedActiveReleaseId: parent?.releaseId ?? null,
  });
  return { snapshot, installationId };
}

export function createAppRegistryFor(db: DatabaseSync): AppRegistry {
  return createAppRegistry(db);
}
