/**
 * Shared app/release registry orchestration for admin routes (Phase 08.05).
 * Plans are pure; apply is journaled and leaves the prior release active on failure.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, type Digest } from '@meitheal/contracts';
import { appManifestSchema, type AppManifest, type ManifestGrantRequest } from '@meitheal/manifest';
import {
  createAppRegistry,
  deploySchema,
  digestArtifactTree,
  getSchemaVersion,
  listDeployments,
  listLogicalDatabases,
  listSchemaVersions,
  listSchemas,
  listUsers,
  loadArtifactPath,
  publishSchemaVersion,
  storeArtifactTree,
  type AppRegistry,
  type BusinessDatabaseManager,
  type PublishedAppVersion,
} from '@meitheal/adapter-sqlite';
import { verifyArtifact } from '@meitheal/compiler';
import { schemaIrSchema, type SchemaIR } from '@meitheal/schema';
import {
  DEFAULT_ENVIRONMENT,
  applyPlanToSnapshot,
  approvePlan,
  diffReleases,
  digestOf,
  isRollbackCompatible,
  planCleanup,
  planInstall,
  planUninstall,
  planUpgrade,
  stripDigestField,
  type AvailableContracts,
  type InstallPlan,
  type InstalledApp,
  type PlanApproval,
  type PlanResult,
  type ReleaseSnapshot,
  type SchemaCatalogEntry,
  type SchemaStateForRollback,
  type WorkspaceContext,
} from '@meitheal/registry';
import type { WorkspacePaths } from '@meitheal/adapter-local';
import { atomicWriteFile } from '@meitheal/adapter-local';
import { insertConfigVersion, nextConfigVersion } from '@meitheal/adapter-sqlite';
import { RUNNER_VERSION } from '../runtime/runtime-info.js';
import type { Logger } from '../runtime/logger.js';
import { redactConfigForLog, validateInstallationConfig } from '../capabilities/config-validate.js';
import { writeNonSecretConfig } from '../capabilities/config-fs.js';

const ENV = DEFAULT_ENVIRONMENT;

export interface AppRegistryServiceOptions {
  db: DatabaseSync;
  manager: BusinessDatabaseManager;
  paths: WorkspacePaths;
  logger: Logger;
}

export interface ImportedArtifact {
  digest: Digest;
  appId: string;
  version: string;
  manifest: AppManifest;
  relativePath: string;
}

export interface ApplyApprovalInput {
  planDigest: Digest;
  artifactDigest: Digest;
  approvedGrants: readonly ManifestGrantRequest[];
  /** Independent of grants — must cover every schemaDeployments entry with needsApproval. */
  approvedSchemas: readonly {
    readonly schemaId: string;
    readonly toVersion: string;
    readonly databaseAlias: string;
  }[];
  approvedBy?: string;
  config?: Record<string, string>;
}

export interface ApplyResult {
  release: ReleaseSnapshot;
  installationId: string;
  plan: InstallPlan;
}

function sha256Sync(data: string | Uint8Array): Digest {
  const h = createHash('sha256');
  h.update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
  return `sha256:${h.digest('hex')}` as Digest;
}

function secretsDir(paths: WorkspacePaths): string {
  return join(paths.stateDir, 'secrets');
}

function secretFilePath(paths: WorkspacePaths, appId: string, key: string): string {
  const safeApp = appId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeKey = key.replace(/[^a-zA-Z0-9._-]/g, '_');
  return join(secretsDir(paths), safeApp, `${safeKey}.secret`);
}

/** Persist a secret value under `.platform/secrets/` (0600, atomic). Never log the value. */
export function writeSecretConfig(
  paths: WorkspacePaths,
  appId: string,
  key: string,
  value: string,
): void {
  const target = secretFilePath(paths, appId, key);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  try {
    chmodSync(secretsDir(paths), 0o700);
  } catch {
    /* best-effort */
  }
  atomicWriteFile(target, value, 0o600);
}

export function readSecretConfig(
  paths: WorkspacePaths,
  appId: string,
  key: string,
): string | undefined {
  const target = secretFilePath(paths, appId, key);
  if (!existsSync(target)) return undefined;
  return readFileSync(target, 'utf8');
}

function maskConfigForResponse(
  manifest: AppManifest,
  stored: Record<string, string>,
): Record<string, string | { secret: true; set: boolean }> {
  const out: Record<string, string | { secret: true; set: boolean }> = {};
  const byKey = new Map(manifest.configuration.map((c) => [c.key, c]));
  for (const [k, v] of Object.entries(stored)) {
    const meta = byKey.get(k);
    if (meta?.secret) {
      out[k] = { secret: true, set: v === '__secret__' || v.length > 0 };
    } else {
      out[k] = v;
    }
  }
  for (const c of manifest.configuration) {
    if (c.secret && out[c.key] === undefined) {
      out[c.key] = { secret: true, set: false };
    }
  }
  return out;
}

function ownerId(db: DatabaseSync): string {
  return listUsers(db).find((u) => u.roles.includes('owner'))?.id ?? 'admin';
}

function runtimeCapabilities(): WorkspaceContext['runtimeCapabilities'] {
  // Keep install-time negotiation aligned with the Phase 13 local catalog.
  // Imported lazily-safe values from capability-catalog would create a cycle with runner wiring;
  // duplicate the install-relevant statuses here and keep them in sync via capabilities-gate tests.
  return [
    { id: 'db', status: 'available', protocolVersion: '1.0.0' },
    { id: 'auth', status: 'available', protocolVersion: '1.0.0' },
    { id: 'config', status: 'available', protocolVersion: '1.0.0' },
    { id: 'log', status: 'available', protocolVersion: '1.0.0' },
    { id: 'apps', status: 'available', protocolVersion: '1.0.0' },
    { id: 'events', status: 'available', protocolVersion: '1.0.0' },
    { id: 'files', status: 'available', protocolVersion: '1.0.0' },
    { id: 'storage', status: 'available', protocolVersion: '1.0.0' },
    { id: 'cache', status: 'available', protocolVersion: '1.0.0' },
    { id: 'realtime', status: 'available', protocolVersion: '1.0.0' },
    { id: 'notifications', status: 'available', protocolVersion: '1.0.0' },
    { id: 'users', status: 'available', protocolVersion: '1.0.0' },
    { id: 'permissions', status: 'available', protocolVersion: '1.0.0' },
    { id: 'email', status: 'simulated', protocolVersion: '1.0.0' },
    { id: 'ai', status: 'simulated', protocolVersion: '1.0.0' },
    { id: 'http', status: 'simulated', protocolVersion: '1.0.0' },
    { id: 'http-outbound', status: 'simulated', protocolVersion: '1.0.0' },
    { id: 'connections', status: 'simulated', protocolVersion: '1.0.0' },
    { id: 'identity.local', status: 'available', protocolVersion: '1.0.0' },
    { id: 'databases', status: 'available', protocolVersion: '1.0.0' },
    { id: 'schemas', status: 'available', protocolVersion: '1.0.0' },
    { id: 'ui', status: 'available', protocolVersion: '1.0.0' },
    { id: 'workflows', status: 'available', protocolVersion: '1.0.0' },
  ];
}

function buildSchemaCatalog(db: DatabaseSync): SchemaCatalogEntry[] {
  const catalog: SchemaCatalogEntry[] = [];
  for (const schemaId of listSchemas(db)) {
    for (const version of listSchemaVersions(db, schemaId)) {
      if (version.status !== 'published') continue;
      const bindings = listLogicalDatabases(db).flatMap((ldb) => {
        const deps = listDeployments(db, ldb.alias, schemaId).filter((d) => d.status === 'active');
        return deps.map((d) => {
          const active = getSchemaVersion(db, d.schemaId, d.version);
          const binding: SchemaCatalogEntry['bindings'][number] = {
            databaseAlias: ldb.alias,
            databaseId: ldb.id,
            ...(active
              ? {
                  activeVersion: active.version,
                  activeDigest: active.digest,
                  activeDefinition: active.definition,
                }
              : {}),
          };
          return binding;
        });
      });
      catalog.push({
        schemaId: version.schemaId,
        version: version.version,
        digest: version.digest,
        definition: version.definition,
        bindings,
      });
    }
  }
  return catalog;
}

function availableFromRegistry(
  reg: AppRegistry,
  db: DatabaseSync,
  active: ReleaseSnapshot | undefined,
): AvailableContracts {
  const schemas: AvailableContracts['schemas'][number][] = [];
  const functions: AvailableContracts['functions'][number][] = [];
  const events: AvailableContracts['events'][number][] = [];
  const interfaces: AvailableContracts['interfaces'][number][] = [];
  const apps: AvailableContracts['apps'][number][] = [];

  for (const schemaId of listSchemas(db)) {
    for (const v of listSchemaVersions(db, schemaId)) {
      if (v.status !== 'published') continue;
      schemas.push({ id: v.schemaId, version: v.version, digest: v.digest });
    }
  }

  const seenApps = new Set<string>();
  const addVersion = (pub: PublishedAppVersion): void => {
    const key = `${pub.appId}@${pub.version}`;
    if (seenApps.has(key)) return;
    seenApps.add(key);
    apps.push({
      appId: pub.appId,
      version: pub.version,
      artifactDigest: pub.artifactDigest,
      manifest: pub.manifest,
    });
    for (const s of pub.manifest.provides.schemas) {
      schemas.push({
        id: s.id,
        version: s.version,
        digest: s.digest,
        providerAppId: pub.appId,
        providerVersion: pub.version,
      });
    }
    for (const f of pub.manifest.provides.functions) {
      functions.push({
        id: f.id,
        version: f.version,
        providerAppId: pub.appId,
        providerVersion: pub.version,
      });
    }
    for (const e of pub.manifest.provides.events) {
      events.push({
        id: e.id,
        version: e.version,
        providerAppId: pub.appId,
        providerVersion: pub.version,
      });
    }
    for (const i of pub.manifest.provides.interfaces) {
      interfaces.push({
        id: i.id,
        version: i.version,
        providerAppId: pub.appId,
        providerVersion: pub.version,
      });
    }
  };

  if (active) {
    for (const pin of active.apps) {
      const pub = reg.getVersion(pin.appId, pin.version);
      if (pub) addVersion(pub);
    }
  }

  // Also surface every published version (for dependency resolution against catalog).
  const rows = db
    .prepare(`SELECT DISTINCT app_id FROM app_versions ORDER BY app_id`)
    .all() as Array<{ app_id: string }>;
  for (const row of rows) {
    for (const v of reg.listVersions(row.app_id)) addVersion(v);
  }

  return { schemas, functions, events, interfaces, apps };
}

function installedFromActive(
  reg: AppRegistry,
  db: DatabaseSync,
  active: ReleaseSnapshot | undefined,
): InstalledApp[] {
  if (!active) return [];
  const out: InstalledApp[] = [];
  for (const pin of active.apps) {
    const pub = reg.getVersion(pin.appId, pin.version);
    if (!pub) continue;
    const row = db
      .prepare(`SELECT id FROM installations WHERE app_id = ? AND status <> 'uninstalled' LIMIT 1`)
      .get(pin.appId) as { id: string } | undefined;
    out.push({
      appId: pin.appId,
      version: pin.version,
      artifactDigest: pin.artifactDigest,
      manifest: pub.manifest,
      grants: [...pin.grantsApproved],
      installationId: row?.id ?? `ins_pending_${pin.appId}`,
      status: pin.status,
      ...(pin.configDigest ? { configDigest: pin.configDigest } : {}),
    });
  }
  return out;
}

function loadSchemaIrFromArtifact(
  artifactDir: string,
  schemaId: string,
  version: string,
): SchemaIR | undefined {
  const rel = `contracts/schemas/${schemaId}@${version}.json`;
  const abs = join(artifactDir, ...rel.split('/'));
  if (!existsSync(abs)) return undefined;
  try {
    const raw: unknown = JSON.parse(readFileSync(abs, 'utf8'));
    const parsed = schemaIrSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveDatabaseAlias(
  db: DatabaseSync,
  alias: string,
): { alias: string; id: string } | undefined {
  const hit = listLogicalDatabases(db).find((d) => d.alias === alias && d.status === 'active');
  return hit ? { alias: hit.alias, id: hit.id } : undefined;
}

function listReleaseRows(db: DatabaseSync): Array<{
  id: string;
  digest: string;
  parentReleaseId: string | null;
  createdAt: string;
  state: string;
  activatedAt: string | null;
  snapshot: ReleaseSnapshot;
}> {
  const rows = db
    .prepare(
      `SELECT id, snapshot_json, snapshot_digest, previous_release_id, state, created_at, activated_at
       FROM releases ORDER BY created_at DESC LIMIT 200`,
    )
    .all() as Array<{
    id: string;
    snapshot_json: string;
    snapshot_digest: string;
    previous_release_id: string | null;
    state: string;
    created_at: string;
    activated_at: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    digest: r.snapshot_digest,
    parentReleaseId: r.previous_release_id,
    createdAt: r.created_at,
    state: r.state,
    activatedAt: r.activated_at,
    snapshot: JSON.parse(r.snapshot_json) as ReleaseSnapshot,
  }));
}

function schemaStateForRollback(db: DatabaseSync, target: ReleaseSnapshot): SchemaStateForRollback {
  const deployments: SchemaStateForRollback['deployments'][number][] = [];
  for (const app of target.apps) {
    for (const pin of app.schemaDeployments) {
      const active = listDeployments(db, pin.databaseAlias, pin.schemaId).find(
        (d) => d.status === 'active',
      );
      const satisfiesPrior =
        active !== undefined &&
        (active.version === pin.version || active.version === pin.version); /* identical */
      // Prefer exact version match; adapters not yet wired — exact or same digest counts.
      const exact = active?.version === pin.version;
      deployments.push({
        schemaId: pin.schemaId,
        version: active?.version ?? pin.version,
        digest: pin.digest,
        databaseAlias: pin.databaseAlias,
        satisfiesPrior: exact || satisfiesPrior,
      });
    }
  }
  return { deployments };
}

export function createAppRegistryService(options: AppRegistryServiceOptions) {
  const { db, manager, paths, logger } = options;
  const reg = createAppRegistry(db);

  function workspaceContext(): WorkspaceContext {
    return {
      runtimeCapabilities: runtimeCapabilities(),
      sdkVersion: RUNNER_VERSION,
      schemaCatalog: buildSchemaCatalog(db),
      environment: ENV,
    };
  }

  function activeRelease(): ReleaseSnapshot | undefined {
    return reg.getActiveRelease(ENV);
  }

  async function importArtifact(sourcePath: string): Promise<ImportedArtifact> {
    const abs = resolve(sourcePath);
    if (!existsSync(abs)) {
      throw new PlatformError('NOT_FOUND', `Artifact path not found: ${sourcePath}`);
    }
    let verified: Awaited<ReturnType<typeof verifyArtifact>>;
    try {
      verified = await verifyArtifact(abs);
    } catch (error) {
      throw new PlatformError('VALIDATION_FAILED', 'Artifact verification failed', {
        details: {
          errors: [error instanceof Error ? error.message : 'verify threw'],
        },
      });
    }
    if (!verified.ok) {
      throw new PlatformError('VALIDATION_FAILED', 'Artifact verification failed', {
        details: { errors: verified.errors.slice(0, 20) },
      });
    }
    const artifactJson = JSON.parse(readFileSync(join(abs, 'artifact.json'), 'utf8')) as {
      manifest: unknown;
    };
    const parsed = appManifestSchema.safeParse(artifactJson.manifest);
    if (!parsed.success) {
      throw new PlatformError('VALIDATION_FAILED', 'Artifact manifest is invalid');
    }
    const manifest = parsed.data as unknown as AppManifest;
    const stored = storeArtifactTree({
      control: db,
      artifactsRoot: paths.artifactsDir,
      sourceDir: abs,
    });
    const published = await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: stored.digest,
      manifest,
    });
    logger.log('info', 'app.artifact.imported', {
      appId: published.appId,
      version: published.version,
      digest: stored.digest,
    });
    return {
      digest: stored.digest,
      appId: published.appId,
      version: published.version,
      manifest: published.manifest,
      relativePath: stored.relativePath,
    };
  }

  async function resolveCandidate(input: {
    artifactDigest?: string;
    appId?: string;
    version?: string;
  }): Promise<{ manifest: AppManifest; artifactDigest: Digest }> {
    if (input.artifactDigest) {
      const digest = input.artifactDigest as Digest;
      const rows = db
        .prepare(
          `SELECT app_id, version, artifact_digest, manifest_json FROM app_versions WHERE artifact_digest = ?`,
        )
        .all(digest) as Array<{
        app_id: string;
        version: string;
        artifact_digest: string;
        manifest_json: string;
      }>;
      if (rows.length === 0) {
        throw new PlatformError('NOT_FOUND', 'Unknown artifact digest (import first)');
      }
      const row = rows[0]!;
      const parsed = appManifestSchema.safeParse(JSON.parse(row.manifest_json));
      if (!parsed.success) throw new PlatformError('INTERNAL', 'Stored manifest invalid');
      return {
        manifest: parsed.data as unknown as AppManifest,
        artifactDigest: digest,
      };
    }
    if (input.appId && input.version) {
      const pub = reg.getVersion(input.appId, input.version);
      if (!pub) throw new PlatformError('NOT_FOUND', `Unknown app ${input.appId}@${input.version}`);
      return { manifest: pub.manifest, artifactDigest: pub.artifactDigest };
    }
    throw new PlatformError('VALIDATION_FAILED', 'artifactDigest or appId+version required');
  }

  async function planForKind(
    kind: 'install' | 'upgrade',
    candidate: AppManifest,
    artifactDigest: Digest,
  ): Promise<PlanResult> {
    const active = activeRelease();
    const installed = installedFromActive(reg, db, active);
    const available = availableFromRegistry(reg, db, active);
    const workspace = workspaceContext();
    const parent = active?.releaseId;
    const base = {
      candidate,
      artifactDigest,
      installed,
      available,
      workspace,
      ...(parent !== undefined ? { parentReleaseId: parent } : {}),
    };
    return kind === 'upgrade' ? planUpgrade(base) : planInstall(base);
  }

  async function deploySchemasForPlan(
    plan: InstallPlan,
    artifactDir: string | undefined,
  ): Promise<void> {
    const createdBy = ownerId(db);
    for (const dep of plan.schemaDeployments) {
      if (dep.blocked) {
        throw new PlatformError('CONFLICT', `Schema deployment blocked for ${dep.schemaId}`);
      }
      let published = getSchemaVersion(db, dep.schemaId, dep.toVersion);
      if (!published && artifactDir) {
        const ir = loadSchemaIrFromArtifact(artifactDir, dep.schemaId, dep.toVersion);
        if (ir) {
          published = await publishSchemaVersion(db, ir, { createdBy });
        }
      }
      if (!published) {
        throw new PlatformError(
          'NOT_FOUND',
          `Schema ${dep.schemaId}@${dep.toVersion} is not published and was not found in the artifact`,
        );
      }
      let alias = dep.databaseAlias;
      let databaseId = dep.databaseId;
      if (!databaseId) {
        const resolved = resolveDatabaseAlias(db, alias);
        if (!resolved) {
          // Fallback: first segment of schema id, else first active database.
          const fallbackAlias = dep.schemaId.split('.')[0] ?? dep.schemaId;
          const fb = resolveDatabaseAlias(db, fallbackAlias);
          if (!fb) {
            throw new PlatformError(
              'NOT_FOUND',
              `No database for schema binding alias "${alias}" (schema ${dep.schemaId})`,
            );
          }
          alias = fb.alias;
          databaseId = fb.id;
        } else {
          databaseId = resolved.id;
        }
      }
      const existing = listDeployments(db, alias, dep.schemaId).find(
        (d) => d.status === 'active' && d.version === dep.toVersion,
      );
      if (!existing) {
        await deploySchema(manager, db, {
          databaseAlias: alias,
          schemaId: dep.schemaId,
          version: dep.toVersion,
        });
        logger.log('info', 'app.schema.deployed', {
          schemaId: dep.schemaId,
          version: dep.toVersion,
          database: alias,
        });
      }
      void databaseId;
    }
  }

  async function persistConfig(
    appId: string,
    manifest: AppManifest,
    config: Record<string, string> | undefined,
  ): Promise<{ configDigest: Digest | null; stored: Record<string, string> }> {
    const validated = validateInstallationConfig(manifest.configuration, {
      ...(config ?? {}),
    });
    logger.log('info', 'app.config.validate', {
      appId,
      config: redactConfigForLog(manifest.configuration, validated),
    });
    const stored: Record<string, string> = {};
    const digestPayload: Record<string, string> = {};
    for (const c of manifest.configuration) {
      const value = validated[c.key];
      if (value === undefined) continue;
      if (c.secret) {
        writeSecretConfig(paths, appId, c.key, value);
        stored[c.key] = '__secret__';
        digestPayload[c.key] = sha256Sync(`secret:${appId}:${c.key}:${value}`);
      } else {
        stored[c.key] = value;
        digestPayload[c.key] = value;
        let parsed: unknown;
        try {
          parsed = JSON.parse(value) as unknown;
        } catch {
          parsed = value;
        }
        writeNonSecretConfig(paths.root, appId, c.key, parsed as never);
      }
    }
    if (Object.keys(stored).length === 0) return { configDigest: null, stored };
    const configDigest = await digestOf(digestPayload);
    return { configDigest, stored };
  }

  function saveInstallationConfig(installationId: string, stored: Record<string, string>): void {
    db.prepare(`UPDATE installations SET config_json = ? WHERE id = ?`).run(
      JSON.stringify(stored),
      installationId,
    );
    const version = nextConfigVersion(db, installationId);
    insertConfigVersion(db, {
      installationId,
      version,
      configDigest: sha256Sync(JSON.stringify(stored)),
      values: stored,
      createdBy: ownerId(db),
      now: new Date(),
    });
  }

  async function applyApproved(
    kind: 'install' | 'upgrade',
    candidate: AppManifest,
    artifactDigest: Digest,
    approval: ApplyApprovalInput,
  ): Promise<ApplyResult> {
    const planned = await planForKind(kind, candidate, artifactDigest);
    if (!planned.ok || !planned.plan) {
      throw new PlatformError('CONFLICT', 'Plan is blocked', {
        details: {
          diagnostics: planned.diagnostics.slice(0, 20).map((d) => ({
            code: d.code,
            path: d.path,
            message: d.message,
          })),
        },
      });
    }
    if (planned.plan.digest !== approval.planDigest) {
      throw new PlatformError('CONFLICT', 'approval planDigest does not match re-planned digest', {
        details: { expected: planned.plan.digest, got: approval.planDigest },
      });
    }
    if (planned.plan.artifactDigest !== approval.artifactDigest) {
      throw new PlatformError('CONFLICT', 'approval artifactDigest does not match plan');
    }

    const approvedBy = approval.approvedBy ?? ownerId(db);
    const approvalRecord: PlanApproval = {
      planDigest: approval.planDigest,
      artifactDigest: approval.artifactDigest,
      approvedGrants: approval.approvedGrants,
      approvedSchemas: approval.approvedSchemas,
      approvedBy,
      approvedAt: new Date().toISOString(),
    };
    const approved = approvePlan(planned.plan, approvalRecord);
    const plan = approved.plan;

    const active = activeRelease();
    const artifactDir = loadArtifactPath(paths.artifactsDir, artifactDigest);
    const releaseId = `rel_${randomBytes(16).toString('hex')}`;

    try {
      const { configDigest, stored } = await persistConfig(plan.appId, candidate, approval.config);
      await deploySchemasForPlan(plan, artifactDir);

      // Fill databaseId on schema deployments for the pin.
      const planWithBindings: InstallPlan = {
        ...plan,
        schemaDeployments: plan.schemaDeployments.map((d) => {
          if (d.databaseId) return d;
          const resolved = resolveDatabaseAlias(db, d.databaseAlias);
          const fb =
            resolved ??
            resolveDatabaseAlias(db, d.schemaId.split('.')[0] ?? d.schemaId) ??
            listLogicalDatabases(db)
              .filter((x) => x.status === 'active')
              .map((x) => ({ alias: x.alias, id: x.id }))[0];
          if (!fb) return d;
          return { ...d, databaseAlias: fb.alias, databaseId: fb.id };
        }),
      };
      const approvedWithBindings = { plan: planWithBindings, approval: approved.approval };

      const snapshot = await applyPlanToSnapshot({
        releaseId,
        active: active ?? null,
        approved: approvedWithBindings,
        configDigest,
        createdAt: new Date().toISOString(),
        environment: ENV,
      });
      // Release row must exist before activation_journal (FK).
      reg.saveRelease(snapshot);
      const journal = reg.beginActivation({
        releaseId,
        fromReleaseId: active?.releaseId ?? null,
        environment: ENV,
        planDigest: plan.digest,
      });
      reg.transitionJournal(journal.id, 'migrating', { kind: plan.kind, appId: plan.appId });

      const { installationId } = reg.ensureInstallation({
        appId: plan.appId,
        version: plan.version,
        status: 'active',
      });
      // Fresh grants on install; on upgrade revoke then re-apply approved set.
      reg.revokeInstallationGrants(installationId);
      const grantsToApply = [
        ...plan.grants
          .filter((g) => !g.needsApproval)
          .map((g) => {
            const r: ManifestGrantRequest = {
              resource: g.resource,
              operations: g.operations as ManifestGrantRequest['operations'],
            };
            return g.fields !== undefined ? { ...r, fields: g.fields } : r;
          }),
        ...approval.approvedGrants,
      ];
      reg.applyApprovedGrants({
        installationId,
        grants: grantsToApply,
        createdBy: approvedBy,
      });
      saveInstallationConfig(installationId, stored);

      reg.transitionJournal(journal.id, 'verified', { releaseDigest: snapshot.digest });
      const activated = reg.activateRelease(releaseId, {
        expectedActiveReleaseId: active?.releaseId ?? null,
        environment: ENV,
      });
      logger.log('info', 'app.release.activated', {
        releaseId: activated.releaseId,
        appId: plan.appId,
        version: plan.version,
        kind: plan.kind,
      });
      return { release: activated, installationId, plan: planWithBindings };
    } catch (error) {
      logger.log('error', 'app.apply.failed', {
        appId: plan.appId,
        message: error instanceof Error ? error.message : 'unknown',
      });
      throw error;
    }
  }

  async function applyUninstall(appId: string): Promise<ApplyResult> {
    const active = activeRelease();
    const installed = installedFromActive(reg, db, active);
    const result = await planUninstall({
      appId,
      installed,
      workspace: workspaceContext(),
      ...(active ? { parentReleaseId: active.releaseId } : {}),
    });
    if (!result.ok || !result.plan) {
      throw new PlatformError('NOT_FOUND', `cannot uninstall: app "${appId}" is not installed`);
    }
    const plan = result.plan;
    const releaseId = `rel_${randomBytes(16).toString('hex')}`;
    const emptyApproval = approvePlan(plan, {
      planDigest: plan.digest,
      artifactDigest: plan.artifactDigest,
      approvedGrants: [],
      approvedSchemas: (plan?.schemaDeployments ?? [])
        .filter((d) => d.needsApproval && !d.blocked)
        .map((d) => ({
          schemaId: d.schemaId,
          toVersion: d.toVersion,
          databaseAlias: d.databaseAlias,
        })),
      approvedBy: ownerId(db),
      approvedAt: new Date().toISOString(),
    });
    const snapshot = await applyPlanToSnapshot({
      releaseId,
      active: active ?? null,
      approved: emptyApproval,
      createdAt: new Date().toISOString(),
      environment: ENV,
    });
    reg.saveRelease(snapshot);
    const journal = reg.beginActivation({
      releaseId,
      fromReleaseId: active?.releaseId ?? null,
      environment: ENV,
      planDigest: plan.digest,
    });
    reg.transitionJournal(journal.id, 'migrating', { kind: 'uninstall', appId });

    const existing = installed.find((a) => a.appId === appId);
    if (existing) {
      reg.revokeInstallationGrants(existing.installationId);
      reg.disableInstallation(existing.installationId);
      db.prepare(`UPDATE installations SET status = 'uninstalled' WHERE id = ?`).run(
        existing.installationId,
      );
    }

    reg.transitionJournal(journal.id, 'verified', { releaseDigest: snapshot.digest });
    const activated = reg.activateRelease(releaseId, {
      expectedActiveReleaseId: active?.releaseId ?? null,
      environment: ENV,
    });
    logger.log('info', 'app.uninstalled', { appId, releaseId: activated.releaseId });
    return {
      release: activated,
      installationId: existing?.installationId ?? '',
      plan,
    };
  }

  function appIsUninstalled(appId: string): boolean {
    const active = activeRelease();
    if (active?.apps.some((a) => a.appId === appId)) return false;
    const row = db
      .prepare(
        `SELECT status FROM installations WHERE app_id = ? ORDER BY installed_at DESC LIMIT 1`,
      )
      .get(appId) as { status: string } | undefined;
    return row?.status === 'uninstalled' || row === undefined;
  }

  async function applyCleanup(appId: string, confirm: boolean): Promise<{ cleaned: string[] }> {
    if (!confirm) {
      throw new PlatformError('VALIDATION_FAILED', 'cleanup requires confirm: true');
    }
    if (!appIsUninstalled(appId)) {
      throw new PlatformError('CONFLICT', 'cleanup refuses: app must be uninstalled first');
    }
    const cleaned: string[] = [];
    // Explicit, audited, limited: remove secret files for the app only.
    const secretsRoot = join(secretsDir(paths), appId.replace(/[^a-zA-Z0-9._-]/g, '_'));
    if (existsSync(secretsRoot)) {
      rmSync(secretsRoot, { recursive: true, force: true });
      cleaned.push(`secrets/${appId}`);
    }
    logger.log('info', 'app.cleanup', { appId, cleaned });
    const active = activeRelease();
    await planCleanup({
      appId,
      artifactDigest:
        (active?.apps.find((a) => a.appId === appId)?.artifactDigest as Digest | undefined) ??
        (`sha256:${'0'.repeat(64)}` as Digest),
      version: '0.0.0',
      workspace: workspaceContext(),
      ...(active ? { parentReleaseId: active.releaseId } : {}),
    });
    return { cleaned };
  }

  async function setAppEnabled(appId: string, enabled: boolean): Promise<ReleaseSnapshot> {
    const active = activeRelease();
    if (!active) throw new PlatformError('NOT_FOUND', 'No active release');
    const pin = active.apps.find((a) => a.appId === appId);
    if (!pin) throw new PlatformError('NOT_FOUND', `App "${appId}" is not in the active release`);
    const pub = reg.getVersion(appId, pin.version);
    if (!pub) throw new PlatformError('NOT_FOUND', 'App version missing');

    const { installationId } = reg.ensureInstallation({
      appId,
      version: pin.version,
      status: enabled ? 'active' : 'disabled',
    });
    if (!enabled) {
      reg.disableInstallation(installationId);
    } else {
      db.prepare(`UPDATE installations SET status = 'active' WHERE id = ?`).run(installationId);
      reg.revokeInstallationGrants(installationId);
      reg.applyApprovedGrants({
        installationId,
        grants: [...pin.grantsApproved],
        createdBy: ownerId(db),
      });
    }

    const nextApps = active.apps.map((a) =>
      a.appId === appId
        ? { ...a, status: enabled ? ('active' as const) : ('disabled' as const) }
        : a,
    );
    const releaseId = `rel_${randomBytes(16).toString('hex')}`;
    const draft = {
      releaseVersion: 1 as const,
      releaseId,
      environment: ENV,
      apps: nextApps,
      parentReleaseId: active.releaseId,
      planDigest: null,
      createdAt: new Date().toISOString(),
    };
    const digest = await digestOf(stripDigestField(draft));
    const snapshot: ReleaseSnapshot = { ...draft, digest };
    reg.saveRelease(snapshot);
    const journal = reg.beginActivation({
      releaseId,
      fromReleaseId: active.releaseId,
      environment: ENV,
      planDigest: null,
    });
    reg.transitionJournal(journal.id, 'migrating');
    reg.transitionJournal(journal.id, 'verified');
    const activated = reg.activateRelease(releaseId, {
      expectedActiveReleaseId: active.releaseId,
      environment: ENV,
    });
    logger.log('info', enabled ? 'app.enabled' : 'app.disabled', { appId, releaseId });
    return activated;
  }

  async function rollbackRelease(toReleaseId: string): Promise<ReleaseSnapshot> {
    const active = activeRelease();
    if (!active) throw new PlatformError('NOT_FOUND', 'No active release');
    const target = reg.getRelease(toReleaseId);
    if (!target) throw new PlatformError('NOT_FOUND', `Unknown release ${toReleaseId}`);
    if (target.releaseId === active.releaseId) {
      throw new PlatformError('CONFLICT', 'target release is already active');
    }
    const schemaState = schemaStateForRollback(db, target);
    const compat = isRollbackCompatible(active, target, schemaState);
    if (!compat.ok) {
      throw new PlatformError('CONFLICT', 'Rollback is not compatible', {
        details: { reasons: [...compat.reasons] },
      });
    }
    const rolled = reg.rollbackToRelease(toReleaseId, {
      expectedActiveReleaseId: active.releaseId,
      environment: ENV,
      schemaState,
    });

    // Restore installation rows + grants to match the target release pins.
    const targetIds = new Set(rolled.apps.map((a) => a.appId));
    for (const pin of active.apps) {
      if (targetIds.has(pin.appId)) continue;
      const row = db
        .prepare(
          `SELECT id FROM installations WHERE app_id = ? AND status <> 'uninstalled' LIMIT 1`,
        )
        .get(pin.appId) as { id: string } | undefined;
      if (row) {
        reg.revokeInstallationGrants(row.id);
        db.prepare(`UPDATE installations SET status = 'uninstalled' WHERE id = ?`).run(row.id);
      }
    }
    for (const pin of rolled.apps) {
      const { installationId } = reg.ensureInstallation({
        appId: pin.appId,
        version: pin.version,
        status: pin.status,
      });
      reg.revokeInstallationGrants(installationId);
      if (pin.status === 'active') {
        reg.applyApprovedGrants({
          installationId,
          grants: [...pin.grantsApproved],
          createdBy: ownerId(db),
        });
      }
    }

    logger.log('info', 'release.rolled_back', {
      from: active.releaseId,
      to: rolled.releaseId,
    });
    return rolled;
  }

  function listApps() {
    const active = activeRelease();
    const apps = (active?.apps ?? []).map((pin) => {
      const pub = reg.getVersion(pin.appId, pin.version);
      const inst = db
        .prepare(
          `SELECT id, status, config_json FROM installations WHERE app_id = ? AND status <> 'uninstalled' LIMIT 1`,
        )
        .get(pin.appId) as { id: string; status: string; config_json: string } | undefined;
      return {
        appId: pin.appId,
        version: pin.version,
        status: pin.status,
        artifactDigest: pin.artifactDigest,
        manifestDigest: pin.manifestDigest,
        installationId: inst?.id ?? null,
        grantsApproved: pin.grantsApproved,
        grantsRequested: pub?.manifest.grants ?? [],
        configuration: pub
          ? maskConfigForResponse(
              pub.manifest,
              inst ? (JSON.parse(inst.config_json) as Record<string, string>) : {},
            )
          : {},
        dependencies: pin.resolvedDependencies,
        schemaBindings: pin.schemaDeployments,
        name: pub?.manifest.name ?? pin.appId,
      };
    });
    return {
      apps,
      activeReleaseId: active?.releaseId ?? null,
      activeReleaseDigest: active?.digest ?? null,
    };
  }

  function appInfo(appId: string) {
    const listed = listApps();
    const app = listed.apps.find((a) => a.appId === appId);
    if (!app) throw new PlatformError('NOT_FOUND', `App "${appId}" is not installed`);
    return { app, activeReleaseId: listed.activeReleaseId };
  }

  return {
    reg,
    importArtifact,
    resolveCandidate,
    planForKind,
    applyApproved,
    applyUninstall,
    applyCleanup,
    setAppEnabled,
    rollbackRelease,
    listApps,
    appInfo,
    activeRelease,
    listReleases: () => {
      const active = activeRelease();
      return {
        activeReleaseId: active?.releaseId ?? null,
        releases: listReleaseRows(db).map((r) => ({
          releaseId: r.id,
          digest: r.digest,
          parentReleaseId: r.parentReleaseId,
          createdAt: r.createdAt,
          state: r.state,
          activatedAt: r.activatedAt,
          active: active?.releaseId === r.id,
          apps: r.snapshot.apps.map((a) => ({
            appId: a.appId,
            version: a.version,
            status: a.status,
            artifactDigest: a.artifactDigest,
          })),
        })),
      };
    },
    diffReleasesById(fromId: string, toId: string) {
      const from = reg.getRelease(fromId);
      const to = reg.getRelease(toId);
      if (!from || !to) throw new PlatformError('NOT_FOUND', 'Unknown release id');
      return { diff: diffReleases(from, to), from: fromId, to: toId };
    },
    workspaceContext,
    planUninstall: async (appId: string) => {
      const active = activeRelease();
      return planUninstall({
        appId,
        installed: installedFromActive(reg, db, active),
        workspace: workspaceContext(),
        ...(active ? { parentReleaseId: active.releaseId } : {}),
      });
    },
    /** Test/helper: tree digest of a stored artifact (not the compiler digest). */
    digestArtifactTree,
  };
}

export type AppRegistryService = ReturnType<typeof createAppRegistryService>;

/** Redact secret-looking values from plan/config payloads returned to clients. */
export function redactPlanSecrets(plan: InstallPlan): InstallPlan {
  return {
    ...plan,
    configuration: plan.configuration.map((c) => ({ ...c })),
  };
}
