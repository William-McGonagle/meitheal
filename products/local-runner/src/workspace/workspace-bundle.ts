/**
 * Portable workspace export/import format (Phase 14.05–14.07).
 *
 * Directory bundle (path may end in `.bundle`). Never copies raw PostgreSQL files;
 * never exports tokens/secrets by default. Relative paths are traversal-checked.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  lstatSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, SUPPORTED_PROTOCOL_VERSIONS, canonicalize } from '@meitheal/contracts';
import {
  BusinessDatabaseManager,
  backupWorkspace,
  createAppRegistry,
  createLogicalDatabase,
  getLogicalDatabase,
  listLogicalDatabases,
  listSchemaVersions,
  listSchemas,
  logicalDatabasePath,
  openControlDb,
  openDatabase,
  publishSchemaVersion,
  restoreWorkspace,
  type BackupManifest,
  type SchemaDependency,
} from '@meitheal/adapter-sqlite';
import { schemaIrSchema, type SchemaIR } from '@meitheal/schema';
import {
  ensurePrivateDir,
  initWorkspace,
  readWorkspace,
  workspacePaths,
  type WorkspacePaths,
} from '@meitheal/adapter-local';
import { SDK_VERSION } from '@meitheal/sdk';
import { ACCEPTED_SDK_RANGE, RUNNER_VERSION } from '../runtime/runtime-info.js';
import { listLinkedApps } from '../apps/linked-apps.js';
import { generateMockFixtures } from './mock-fixtures.js';

export const BUNDLE_FORMAT_VERSION = 1 as const;
export const BUNDLE_KIND = 'platform.workspace-bundle' as const;

export type BundleDataMode = 'none' | 'mock' | 'sample' | 'snapshot';

export interface BundleChecksum {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

export interface BundleManifest {
  readonly kind: typeof BUNDLE_KIND;
  readonly formatVersion: typeof BUNDLE_FORMAT_VERSION;
  readonly createdAt: string;
  readonly sourceWorkspaceId: string;
  readonly sourceName: string | null;
  readonly contractVersions: {
    readonly protocol: readonly string[];
    readonly sdk: string;
    readonly acceptedSdkRange: string;
    readonly runner: string;
  };
  readonly logicalIds: {
    readonly workspaceId: string;
    readonly environmentId: string;
    readonly databases: readonly { readonly id: string; readonly alias: string }[];
    readonly schemas: readonly { readonly id: string; readonly versions: readonly string[] }[];
    readonly apps: readonly { readonly appId: string; readonly version: string }[];
  };
  readonly dependencyPins: {
    readonly apps: Record<string, string>;
    readonly schemas: Record<string, string>;
    readonly interfaces: Record<string, string>;
  };
  readonly dataMode: BundleDataMode;
  /** Honest disclaimer — sampling alone is not anonymization. */
  readonly dataDisclaimer: string;
  readonly includeArtifacts: boolean;
  readonly checksums: readonly BundleChecksum[];
  readonly notes: readonly string[];
  /** Structured report of workspace content deliberately NOT carried by this bundle. */
  readonly omissions?: readonly BundleOmission[];
}

/**
 * Content that exists in the source workspace but is not exported. Counts only — file names and
 * contents are never listed. Currently: `ctx.storage` blobs (see docs/bundle-format.md).
 */
export interface BundleOmission {
  readonly kind: 'storage-blobs';
  readonly reason: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly installations: number;
  /** True when snapshot mode carries `storage_files` metadata rows whose blobs are absent. */
  readonly metadataRowsInBundle: boolean;
}

export interface ExportBundleOptions {
  readonly workspaceRoot: string;
  readonly destDir: string;
  readonly dataMode: BundleDataMode;
  readonly includeArtifacts?: boolean;
  readonly sampleLimit?: number;
  readonly now?: Date;
}

export interface ExportBundleResult {
  readonly manifest: BundleManifest;
  readonly destDir: string;
}

export interface ImportBundleOptions {
  readonly bundleDir: string;
  readonly directory: string;
  readonly dryRun?: boolean;
  readonly trustArtifacts?: boolean;
  readonly now?: Date;
}

export interface ImportIssue {
  readonly code: string;
  readonly message: string;
  readonly severity: 'error' | 'warning';
  readonly path?: string;
}

export interface ImportBundleResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly workspaceDir: string | null;
  readonly workspaceId: string | null;
  readonly issues: readonly ImportIssue[];
  readonly manifest: BundleManifest | null;
}

const DATA_DISCLAIMERS: Record<BundleDataMode, string> = {
  none: 'Schema/catalog only; no row data included.',
  mock: 'Synthetic relational fixtures only; not production data and not anonymized.',
  sample: 'Explicit authorized sanitized sample. Sampling alone does NOT constitute anonymization.',
  snapshot:
    'Explicit authorized export of workspace rows at export time. Not anonymized; treat as sensitive.',
};

function sha256File(path: string): string {
  const hash = createHash('sha256');
  hash.update(readFileSync(path));
  return `sha256:${hash.digest('hex')}`;
}

function sha256Bytes(buf: Buffer | string): string {
  const hash = createHash('sha256');
  hash.update(typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf);
  return `sha256:${hash.digest('hex')}`;
}

/** Reject path traversal / absolute / NUL / backslash in bundle-relative paths. */
export function assertSafeBundleRelPath(rel: string): string {
  if (
    typeof rel !== 'string' ||
    rel.length === 0 ||
    rel.includes('\0') ||
    rel.includes('\\') ||
    rel.startsWith('/') ||
    rel.split('/').some((p) => p === '..' || p === '' || p === '.')
  ) {
    throw new PlatformError('VALIDATION_FAILED', 'Unsafe path in workspace bundle', {
      details: { path: rel },
    });
  }
  return rel;
}

function resolveInside(root: string, rel: string): string {
  assertSafeBundleRelPath(rel);
  const abs = resolve(root, ...rel.split('/'));
  const rootResolved = resolve(root);
  const relCheck = relative(rootResolved, abs);
  if (relCheck.startsWith(`..${sep}`) || relCheck === '..') {
    throw new PlatformError('VALIDATION_FAILED', 'Path escapes bundle root', {
      details: { path: rel },
    });
  }
  return abs;
}

function writeText(root: string, rel: string, content: string, checksums: BundleChecksum[]): void {
  const abs = resolveInside(root, rel);
  mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
  const body = content.endsWith('\n') ? content : `${content}\n`;
  writeFileSync(abs, body, { mode: 0o600 });
  checksums.push({ path: rel, sha256: sha256Bytes(body), size: Buffer.byteLength(body) });
}

function copyInto(root: string, rel: string, srcFile: string, checksums: BundleChecksum[]): void {
  const abs = resolveInside(root, rel);
  mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
  copyFileSync(srcFile, abs);
  try {
    chmodSync(abs, 0o600);
  } catch {
    /* best-effort */
  }
  const st = statSync(abs);
  checksums.push({ path: rel, sha256: sha256File(abs), size: st.size });
}

function collectTreeFiles(dir: string, base = ''): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === '.' || name === '..') continue;
    const abs = join(dir, name);
    const rel = base ? `${base}/${name}` : name;
    // lstat: symlinks are never followed; they are returned like files so callers can reject them.
    if (lstatSync(abs).isDirectory()) out.push(...collectTreeFiles(abs, rel));
    else out.push(rel);
  }
  return out;
}

/** Copy authorized artifacts from a bundle when the importer explicitly trusts them. */
function copyTrustedArtifacts(
  bundleDir: string,
  manifest: BundleManifest,
  artifactsDir: string,
  trustArtifacts: boolean,
): void {
  if (!trustArtifacts) return;
  for (const c of manifest.checksums.filter((x) => x.path.startsWith('artifacts/'))) {
    const dest = resolveInside(artifactsDir, c.path.slice('artifacts/'.length));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(resolveInside(bundleDir, c.path), dest);
    try {
      chmodSync(dest, 0o600);
    } catch {
      /* best-effort (e.g. Windows ACL model) */
    }
  }
}

/** Snapshot restore only copies SQLite files; recreate the expected private directory layout. */
function ensureWorkspaceLayout(paths: WorkspacePaths): void {
  for (const dir of [
    paths.stateDir,
    paths.databasesDir,
    paths.artifactsDir,
    paths.filesDir,
    paths.stagingDir,
    paths.logsDir,
    paths.backupsDir,
    paths.runDir,
    paths.appsDir,
    paths.generatedDir,
  ]) {
    ensurePrivateDir(dir);
  }
}

/** Control tables holding bearer-token hashes. Cleared from snapshot copies; never exported. */
export const TOKEN_TABLES = ['sessions', 'storage_download_refs'] as const;

function tableRowCountsOf(db: DatabaseSync): Record<string, number> {
  const names = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    )
    .all() as Array<{ name: string }>;
  const counts: Record<string, number> = {};
  for (const { name } of names) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    const row = db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number | bigint };
    counts[name] = Number(row.n);
  }
  return counts;
}

/**
 * Remove token hashes from the snapshot's control DB copy and rewrite its backup-manifest entry
 * (checksum + row counts) so restore verification still holds.
 */
function scrubSnapshotTokens(snapDir: string, bak: BackupManifest): BackupManifest {
  const controlPath = join(snapDir, 'control.sqlite');
  const db = openDatabase(controlPath, { wal: false });
  let rowCounts: Record<string, number>;
  try {
    for (const table of TOKEN_TABLES) {
      const exists = db
        .prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`)
        .get(table);
      if (exists) db.exec(`DELETE FROM "${table}"`);
    }
    db.exec('VACUUM');
    rowCounts = tableRowCountsOf(db);
  } finally {
    db.close();
  }
  const files = bak.files.map((f) =>
    f.path === 'control.sqlite' ? { ...f, sha256: sha256File(controlPath), rowCounts } : f,
  );
  const next: BackupManifest = { ...bak, files };
  writeFileSync(join(snapDir, 'backup-manifest.json'), `${JSON.stringify(next, null, 2)}\n`, {
    mode: 0o600,
  });
  return next;
}

/** Report `ctx.storage` files that this bundle cannot carry (blob export is unsupported). */
export function collectStorageOmissions(
  controlDb: DatabaseSync,
  metadataRowsInBundle: boolean,
): BundleOmission[] {
  let row: { n: number | bigint; bytes: number | bigint | null; installs: number | bigint };
  try {
    row = controlDb
      .prepare(
        `SELECT count(*) AS n, sum(size_bytes) AS bytes, count(DISTINCT installation_id) AS installs
         FROM storage_files`,
      )
      .get() as typeof row;
  } catch {
    return []; // storage tables absent (older control DB)
  }
  const fileCount = Number(row.n);
  if (fileCount === 0) return [];
  return [
    {
      kind: 'storage-blobs',
      reason:
        'Storage blob export is not supported: file contents are not included in workspace bundles. Copy .platform files separately or re-upload after import.',
      fileCount,
      totalBytes: Number(row.bytes ?? 0),
      installations: Number(row.installs),
      metadataRowsInBundle,
    },
  ];
}

function openManager(paths: WorkspacePaths, controlDb: DatabaseSync): BusinessDatabaseManager {
  return new BusinessDatabaseManager({
    controlDb,
    databasesDir: paths.databasesDir,
  });
}

/**
 * Export a portable workspace bundle into `destDir` (must be empty/missing).
 * Secrets under `.platform/secrets`, admin keys, sessions and tokens are never included.
 */
export async function exportWorkspaceBundle(
  options: ExportBundleOptions,
): Promise<ExportBundleResult> {
  const destDir = resolve(options.destDir);
  if (existsSync(destDir) && readdirSync(destDir).length > 0) {
    throw new PlatformError('CONFLICT', 'Bundle destination must be empty or new');
  }
  mkdirSync(destDir, { recursive: true, mode: 0o700 });

  const workspace = readWorkspace(options.workspaceRoot);
  const paths = workspace.paths;
  const opened = openControlDb(paths.controlDb);
  const controlDb = opened.db;
  const manager = openManager(paths, controlDb);
  const checksums: BundleChecksum[] = [];
  const notes: string[] = [
    'Tokens, session secrets and `.platform/secrets` are never exported.',
    'Generated metadata may be regenerated after import.',
    DATA_DISCLAIMERS[options.dataMode],
  ];

  try {
    const schemaIds = listSchemas(controlDb);
    const schemasMeta: Array<{ id: string; versions: string[] }> = [];
    const schemaDeps: Record<string, readonly SchemaDependency[]> = {};
    for (const id of schemaIds) {
      const versions = listSchemaVersions(controlDb, id);
      schemasMeta.push({ id, versions: versions.map((v) => v.version) });
      for (const v of versions) {
        writeText(
          destDir,
          `schemas/${id}@${v.version}.json`,
          canonicalize(v.definition),
          checksums,
        );
        if (v.dependencies.length > 0) schemaDeps[`${id}@${v.version}`] = v.dependencies;
      }
    }
    writeText(destDir, 'schema-dependencies.json', canonicalize(schemaDeps), checksums);

    const registry = createAppRegistry(controlDb);
    const active = registry.getActiveRelease();
    const apps: Array<{ appId: string; version: string }> = [];
    if (active) {
      writeText(destDir, 'releases/active.json', canonicalize(active), checksums);
      for (const app of active.apps) {
        apps.push({ appId: app.appId, version: app.version });
      }
    }

    const linked = listLinkedApps(paths);
    if (linked.length > 0) {
      writeText(
        destDir,
        'linked-apps.json',
        JSON.stringify(
          {
            formatVersion: 1,
            note: 'Source paths are recorded as relative when inside the workspace; absolute paths are omitted for portability.',
            apps: linked.map((a) => ({
              appId: a.appId,
              relativePath: a.relativePath,
              trusted: a.trusted,
            })),
          },
          null,
          2,
        ),
        checksums,
      );
      notes.push(
        'Linked apps export relative paths only; re-link absolute source after import if needed.',
      );
    }

    const includeArtifacts = options.includeArtifacts === true;
    if (includeArtifacts && existsSync(paths.artifactsDir)) {
      for (const rel of collectTreeFiles(paths.artifactsDir)) {
        if (!lstatSync(join(paths.artifactsDir, rel)).isFile()) {
          notes.push(`Skipped non-regular artifact path: ${rel}`);
          continue;
        }
        if (rel.toLowerCase().includes('secret') || rel.endsWith('.key')) {
          notes.push(`Skipped artifact path that looks secret: ${rel}`);
          continue;
        }
        copyInto(destDir, `artifacts/${rel}`, join(paths.artifactsDir, rel), checksums);
      }
    }

    const databases = listLogicalDatabases(controlDb)
      .filter((d) => d.status === 'active')
      .map((d) => ({ id: d.id, alias: d.alias }));

    if (options.dataMode === 'snapshot') {
      const snapDir = join(destDir, 'snapshot');
      mkdirSync(snapDir, { recursive: true, mode: 0o700 });
      const bak = scrubSnapshotTokens(
        snapDir,
        await backupWorkspace({
          controlDb,
          controlDbPath: paths.controlDb,
          manager,
          destDir: snapDir,
        }),
      );
      for (const f of bak.files) {
        const abs = join(snapDir, f.path);
        checksums.push({
          path: `snapshot/${f.path}`,
          sha256: f.sha256,
          size: existsSync(abs) ? statSync(abs).size : 0,
        });
      }
      // backup-manifest is written by backupWorkspace; record its checksum too
      const manifPath = join(snapDir, 'backup-manifest.json');
      if (
        existsSync(manifPath) &&
        !checksums.some((c) => c.path === 'snapshot/backup-manifest.json')
      ) {
        checksums.push({
          path: 'snapshot/backup-manifest.json',
          sha256: sha256File(manifPath),
          size: statSync(manifPath).size,
        });
      }
      notes.push(
        'Snapshot mode embeds an online SQLite backup with session/download token hashes removed; restore via workspace import.',
      );
    } else if (options.dataMode === 'mock' || options.dataMode === 'sample') {
      exportRowFixtures({
        destDir,
        controlDb,
        paths,
        mode: options.dataMode,
        sampleLimit: options.sampleLimit ?? 25,
        checksums,
        notes,
      });
    }

    let dependencyPins: BundleManifest['dependencyPins'] = {
      apps: {},
      schemas: {},
      interfaces: {},
    };
    if (existsSync(paths.lockFile)) {
      try {
        const lock = JSON.parse(readFileSync(paths.lockFile, 'utf8')) as {
          apps?: Record<string, string>;
          schemas?: Record<string, string>;
          interfaces?: Record<string, string>;
        };
        dependencyPins = {
          apps: { ...(lock.apps ?? {}) },
          schemas: { ...(lock.schemas ?? {}) },
          interfaces: { ...(lock.interfaces ?? {}) },
        };
      } catch {
        notes.push('platform.lock.json could not be parsed; pins omitted.');
      }
    }

    const omissions = collectStorageOmissions(controlDb, options.dataMode === 'snapshot');
    for (const o of omissions) {
      notes.push(
        `Omitted ${o.fileCount} storage file blob(s) (${o.totalBytes} bytes, ${o.installations} installation(s)); see manifest.omissions.`,
      );
    }

    const manifest: BundleManifest = {
      kind: BUNDLE_KIND,
      formatVersion: BUNDLE_FORMAT_VERSION,
      createdAt: (options.now ?? new Date()).toISOString(),
      sourceWorkspaceId: workspace.file.workspaceId,
      sourceName: workspace.file.name ?? null,
      contractVersions: {
        protocol: [...SUPPORTED_PROTOCOL_VERSIONS],
        sdk: SDK_VERSION,
        acceptedSdkRange: ACCEPTED_SDK_RANGE,
        runner: RUNNER_VERSION,
      },
      logicalIds: {
        workspaceId: workspace.file.workspaceId,
        environmentId: workspace.file.environmentId,
        databases,
        schemas: schemasMeta,
        apps,
      },
      dependencyPins,
      dataMode: options.dataMode,
      dataDisclaimer: DATA_DISCLAIMERS[options.dataMode],
      includeArtifacts,
      checksums: checksums.slice().sort((a, b) => a.path.localeCompare(b.path)),
      notes,
      ...(omissions.length > 0 ? { omissions } : {}),
    };

    writeFileSync(join(destDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o600,
    });
    return { manifest, destDir };
  } finally {
    await manager.closeAll();
    controlDb.close();
  }
}

function exportRowFixtures(options: {
  destDir: string;
  controlDb: DatabaseSync;
  paths: WorkspacePaths;
  mode: 'mock' | 'sample';
  sampleLimit: number;
  checksums: BundleChecksum[];
  notes: string[];
}): void {
  const logicals = listLogicalDatabases(options.controlDb).filter((d) => d.status === 'active');
  for (const logical of logicals) {
    const filePath = logicalDatabasePath(options.paths.databasesDir, logical);
    if (!existsSync(filePath)) {
      options.notes.push(`Missing database file for ${logical.alias}; skipped.`);
      continue;
    }
    const db = openDatabase(filePath, { readOnly: true, wal: false });
    try {
      const names = (
        db
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_%' ESCAPE '\\'
             ORDER BY name`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      const tables: Record<string, unknown[]> = {};
      if (options.mode === 'mock') {
        // Synthetic related rows derived from DDL only; source rows are never read.
        const mock = generateMockFixtures(db, { alias: logical.alias });
        // Parents first (generator order) so `database seed` can insert with foreign keys enforced.
        for (const name of Object.keys(mock.tables)) tables[name] = mock.tables[name] ?? [];
        for (const name of names) tables[name] ??= [];
        options.notes.push(...mock.notes);
      }
      if (options.mode === 'sample') {
        for (const name of names) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
          const rows = db.prepare(`SELECT * FROM "${name}" LIMIT ?`).all(options.sampleLimit);
          tables[name] = rows;
          if (rows.length >= options.sampleLimit) {
            options.notes.push(
              `sample: truncated ${logical.alias}.${name} at ${options.sampleLimit} rows; relations may be incomplete.`,
            );
          }
        }
      }
      writeText(
        options.destDir,
        `data/${logical.alias}.json`,
        JSON.stringify(
          {
            databaseAlias: logical.alias,
            databaseId: logical.id,
            mode: options.mode,
            anonymizationClaim: false,
            tables,
          },
          null,
          2,
        ),
        options.checksums,
      );
    } finally {
      db.close();
    }
  }
}

function readManifest(bundleDir: string): BundleManifest {
  const path = join(bundleDir, 'manifest.json');
  if (!existsSync(path)) {
    throw new PlatformError('NOT_FOUND', 'Bundle manifest.json is missing');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new PlatformError('VALIDATION_FAILED', 'Bundle manifest.json is not valid JSON', {
      cause: error,
    });
  }
  if (
    raw === null ||
    typeof raw !== 'object' ||
    (raw as BundleManifest).kind !== BUNDLE_KIND ||
    (raw as BundleManifest).formatVersion !== BUNDLE_FORMAT_VERSION
  ) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      'Unsupported or corrupt workspace bundle manifest',
    );
  }
  return raw as BundleManifest;
}

function verifyChecksums(bundleDir: string, manifest: BundleManifest): ImportIssue[] {
  const issues: ImportIssue[] = [];
  const seen = new Set<string>();
  for (const entry of manifest.checksums) {
    try {
      assertSafeBundleRelPath(entry.path);
    } catch {
      issues.push({
        code: 'UNSAFE_PATH',
        message: `Unsafe checksum path: ${entry.path}`,
        severity: 'error',
        path: entry.path,
      });
      continue;
    }
    seen.add(entry.path);
    const abs = resolveInside(bundleDir, entry.path);
    if (!existsSync(abs)) {
      issues.push({
        code: 'MISSING_FILE',
        message: `Checksum lists missing file: ${entry.path}`,
        severity: 'error',
        path: entry.path,
      });
      continue;
    }
    const realRoot = realpathSync(bundleDir);
    if (!lstatSync(abs).isFile() || !realpathSync(abs).startsWith(`${realRoot}${sep}`)) {
      issues.push({
        code: 'UNSAFE_PATH',
        message: `Not a regular file inside the bundle: ${entry.path}`,
        severity: 'error',
        path: entry.path,
      });
      continue;
    }
    const digest = sha256File(abs);
    if (digest !== entry.sha256) {
      issues.push({
        code: 'CHECKSUM_MISMATCH',
        message: `Checksum mismatch for ${entry.path}`,
        severity: 'error',
        path: entry.path,
      });
    }
  }
  for (const rel of collectTreeFiles(bundleDir)) {
    if (rel === 'manifest.json') continue;
    if (seen.has(rel)) continue;
    if (rel.startsWith('snapshot/') && seen.has('snapshot/backup-manifest.json')) continue;
    issues.push({
      code: 'UNEXPECTED_FILE',
      message: `File present but not in checksums: ${rel}`,
      // Unexpected files are fatal: a smuggled path must never be ignored on import.
      severity: 'error',
      path: rel,
    });
  }
  return issues;
}

function checkSchemaCompatibility(manifest: BundleManifest): ImportIssue[] {
  const issues: ImportIssue[] = [];
  const localProtocols = new Set<string>(SUPPORTED_PROTOCOL_VERSIONS);
  const overlap = manifest.contractVersions.protocol.filter((p) => localProtocols.has(p));
  if (overlap.length === 0) {
    issues.push({
      code: 'PROTOCOL_INCOMPATIBLE',
      message: `Bundle protocols [${manifest.contractVersions.protocol.join(', ')}] share no overlap with runner [${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}]`,
      severity: 'error',
    });
  }
  return issues;
}

/** Parse schema IR files; each must match `schemas/<id>@<version>.json` and the manifest's logical IDs. */
function readBundleSchemas(
  bundleDir: string,
  manifest: BundleManifest,
  issues: ImportIssue[],
): SchemaIR[] {
  const out: SchemaIR[] = [];
  const listed = new Set(
    manifest.logicalIds.schemas.flatMap((s) => s.versions.map((v) => `${s.id}@${v}`)),
  );
  const seen = new Set<string>();
  for (const c of manifest.checksums.filter((x) => x.path.startsWith('schemas/'))) {
    const key = c.path.slice('schemas/'.length).replace(/\.json$/, '');
    let ir: SchemaIR;
    try {
      const parsed = schemaIrSchema.safeParse(
        JSON.parse(readFileSync(resolveInside(bundleDir, c.path), 'utf8')),
      );
      if (!parsed.success) throw new Error('invalid schema IR');
      ir = parsed.data as SchemaIR;
    } catch {
      issues.push({
        code: 'INVALID_SCHEMA',
        message: `${c.path} is not a valid schema IR`,
        severity: 'error',
        path: c.path,
      });
      continue;
    }
    if (`${ir.id}@${ir.version}` !== key || !listed.has(key)) {
      issues.push({
        code: 'SCHEMA_ID_MISMATCH',
        message: `${c.path} does not match logical ID ${ir.id}@${ir.version}`,
        severity: 'error',
        path: c.path,
      });
      continue;
    }
    seen.add(key);
    out.push(ir);
  }
  for (const key of listed) {
    if (!seen.has(key)) {
      issues.push({
        code: 'MISSING_SCHEMA',
        message: `Manifest lists ${key} but the bundle has no matching schema file`,
        severity: 'error',
      });
    }
  }
  return out;
}

/**
 * Import a workspace bundle into a NEW directory. Dry-run validates without writing.
 * Never silently overwrites an existing workspace.
 */
export async function importWorkspaceBundle(
  options: ImportBundleOptions,
): Promise<ImportBundleResult> {
  const bundleDir = resolve(options.bundleDir);
  const directory = resolve(options.directory);
  const issues: ImportIssue[] = [];

  if (!existsSync(bundleDir) || !statSync(bundleDir).isDirectory()) {
    return {
      ok: false,
      dryRun: options.dryRun === true,
      workspaceDir: null,
      workspaceId: null,
      issues: [
        {
          code: 'BUNDLE_NOT_FOUND',
          message: `Bundle directory not found: ${bundleDir}`,
          severity: 'error',
        },
      ],
      manifest: null,
    };
  }

  let manifest: BundleManifest;
  try {
    manifest = readManifest(bundleDir);
  } catch (error) {
    return {
      ok: false,
      dryRun: options.dryRun === true,
      workspaceDir: null,
      workspaceId: null,
      issues: [
        {
          code: 'CORRUPT_BUNDLE',
          message: error instanceof Error ? error.message : 'Corrupt bundle',
          severity: 'error',
        },
      ],
      manifest: null,
    };
  }

  issues.push(...verifyChecksums(bundleDir, manifest));
  issues.push(...checkSchemaCompatibility(manifest));

  const artifactFiles = manifest.checksums.filter((c) => c.path.startsWith('artifacts/'));
  if (artifactFiles.length > 0 && options.trustArtifacts !== true) {
    issues.push({
      code: 'ARTIFACT_TRUST_REQUIRED',
      message: `${artifactFiles.length} artifact file(s) require --trust-artifacts for activation (dry-run still ok)`,
      severity: options.dryRun === true ? 'warning' : 'error',
    });
  }

  for (const o of Array.isArray(manifest.omissions) ? manifest.omissions : []) {
    if (o?.kind === 'storage-blobs') {
      issues.push({
        code: 'STORAGE_BLOBS_OMITTED',
        message: `Bundle omits ${o.fileCount} storage file blob(s) (${o.totalBytes} bytes)${o.metadataRowsInBundle ? '; imported file metadata will point at missing content' : ''}`,
        severity: 'warning',
      });
    }
  }

  if (!manifest.logicalIds.workspaceId.startsWith('ws_')) {
    issues.push({
      code: 'INVALID_WORKSPACE_ID',
      message: 'logicalIds.workspaceId must be a ws_ id',
      severity: 'error',
    });
  }

  const schemas = issues.some((i) => i.severity === 'error')
    ? []
    : readBundleSchemas(bundleDir, manifest, issues);
  const aliases = manifest.logicalIds.databases.map((d) => d.alias);
  if (new Set(aliases).size !== aliases.length) {
    issues.push({
      code: 'DUPLICATE_DATABASE_ALIAS',
      message: 'logicalIds.databases contains duplicate aliases',
      severity: 'error',
    });
  }

  if (manifest.dataMode === 'mock' || manifest.dataMode === 'sample') {
    for (const c of manifest.checksums.filter((x) => x.path.startsWith('data/'))) {
      try {
        const raw = JSON.parse(readFileSync(resolveInside(bundleDir, c.path), 'utf8')) as {
          anonymizationClaim?: unknown;
          tables?: unknown;
        };
        if (raw.anonymizationClaim === true) {
          issues.push({
            code: 'FALSE_ANONYMIZATION',
            message: `${c.path} claims anonymization; refused (sampling is not anonymization)`,
            severity: 'error',
            path: c.path,
          });
        }
        if (raw.tables === null || typeof raw.tables !== 'object') {
          issues.push({
            code: 'INVALID_FIXTURE',
            message: `${c.path} has invalid tables payload`,
            severity: 'error',
            path: c.path,
          });
        }
      } catch {
        issues.push({
          code: 'INVALID_FIXTURE',
          message: `Cannot parse fixture ${c.path}`,
          severity: 'error',
          path: c.path,
        });
      }
    }
  }

  const fatal = issues.some((i) => i.severity === 'error');
  if (options.dryRun === true || fatal) {
    return {
      ok: !fatal,
      dryRun: options.dryRun === true,
      workspaceDir: null,
      workspaceId: null,
      issues,
      manifest,
    };
  }

  if (existsSync(directory) && readdirSync(directory).length > 0) {
    issues.push({
      code: 'TARGET_NOT_EMPTY',
      message: 'Import target must be a new or empty directory (never silently overwrite)',
      severity: 'error',
    });
    return {
      ok: false,
      dryRun: false,
      workspaceDir: null,
      workspaceId: null,
      issues,
      manifest,
    };
  }

  const stagingParent = dirname(directory);
  mkdirSync(stagingParent, { recursive: true });
  const staging = join(stagingParent, `.import-staging-${randomBytes(6).toString('hex')}`);
  rmSync(staging, { recursive: true, force: true });

  try {
    if (manifest.dataMode === 'snapshot' && existsSync(join(bundleDir, 'snapshot'))) {
      restoreWorkspace(join(bundleDir, 'snapshot'), staging);
      const paths = workspacePaths(staging);
      if (!existsSync(paths.workspaceFile)) {
        writeFileSync(
          paths.workspaceFile,
          `${JSON.stringify(
            {
              formatVersion: 1,
              workspaceId: manifest.logicalIds.workspaceId,
              environmentId: manifest.logicalIds.environmentId,
              createdAt: (options.now ?? new Date()).toISOString(),
              ...(manifest.sourceName ? { name: manifest.sourceName } : {}),
            },
            null,
            2,
          )}\n`,
          { mode: 0o644 },
        );
      }
      if (!existsSync(paths.lockFile)) {
        writeFileSync(
          paths.lockFile,
          `${JSON.stringify(
            {
              formatVersion: 1,
              runtime: { protocol: SUPPORTED_PROTOCOL_VERSIONS[0] },
              apps: manifest.dependencyPins.apps,
              schemas: manifest.dependencyPins.schemas,
              interfaces: manifest.dependencyPins.interfaces,
            },
            null,
            2,
          )}\n`,
          { mode: 0o644 },
        );
      }
      ensureWorkspaceLayout(paths);
      // Snapshot restores control + logical DBs only; installed apps still need artifacts on disk.
      copyTrustedArtifacts(
        bundleDir,
        manifest,
        paths.artifactsDir,
        options.trustArtifacts === true,
      );
    } else {
      initWorkspace(staging, {
        name: manifest.sourceName ?? `imported-${manifest.sourceWorkspaceId.slice(0, 12)}`,
      });
      const paths = workspacePaths(staging);
      const opened = openControlDb(paths.controlDb);
      try {
        // Logical IDs preserved: schema id@version and database aliases (internal db ids are new).
        const depsPath = join(bundleDir, 'schema-dependencies.json');
        const deps = existsSync(depsPath)
          ? (JSON.parse(readFileSync(depsPath, 'utf8')) as Record<string, SchemaDependency[]>)
          : {};
        const pending = [...schemas];
        const done = new Set<string>();
        while (pending.length > 0) {
          const index = pending.findIndex((ir) =>
            (deps[`${ir.id}@${ir.version}`] ?? []).every((d) =>
              done.has(`${d.schemaId}@${d.version}`),
            ),
          );
          if (index < 0) {
            throw new PlatformError(
              'VALIDATION_FAILED',
              'bundle schema dependencies are unresolved or cyclic',
            );
          }
          const [ir] = pending.splice(index, 1) as [SchemaIR];
          const key = `${ir.id}@${ir.version}`;
          await publishSchemaVersion(opened.db, ir, {
            createdBy: 'workspace-import',
            dependencies: deps[key] ?? [],
          });
          done.add(key);
        }
        for (const d of manifest.logicalIds.databases) {
          if (!getLogicalDatabase(opened.db, d.alias)) {
            createLogicalDatabase(opened.db, { alias: d.alias, databasesDir: paths.databasesDir });
          }
        }
      } finally {
        opened.db.close();
      }
      const review = join(paths.stateDir, 'import-review');
      mkdirSync(review, { recursive: true, mode: 0o700 });
      for (const c of manifest.checksums.filter((x) => x.path.startsWith('data/'))) {
        const dest = resolveInside(review, c.path);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        copyFileSync(resolveInside(bundleDir, c.path), dest);
      }
      writeFileSync(
        join(review, 'import-report.json'),
        `${JSON.stringify(
          {
            importedFrom: manifest.sourceWorkspaceId,
            dataMode: manifest.dataMode,
            at: (options.now ?? new Date()).toISOString(),
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );
      copyTrustedArtifacts(
        bundleDir,
        manifest,
        paths.artifactsDir,
        options.trustArtifacts === true,
      );
    }

    if (existsSync(directory)) {
      if (readdirSync(directory).length > 0) {
        throw new PlatformError('CONFLICT', 'Import target became non-empty during staging');
      }
      rmSync(directory, { recursive: true, force: true });
    }
    renameSync(staging, directory);
    const ws = readWorkspace(directory);
    return {
      ok: true,
      dryRun: false,
      workspaceDir: directory,
      workspaceId: ws.file.workspaceId,
      issues,
      manifest,
    };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    issues.push({
      code: 'IMPORT_FAILED',
      message: error instanceof Error ? error.message : 'Import failed',
      severity: 'error',
    });
    return {
      ok: false,
      dryRun: false,
      workspaceDir: null,
      workspaceId: null,
      issues,
      manifest,
    };
  }
}

/** Offline workspace backup with recovery instructions (Phase 14.09). */
export async function backupWorkspaceWithInstructions(options: {
  workspaceRoot: string;
  destDir?: string;
}): Promise<{
  destination: string;
  manifest: BackupManifest;
  recoveryInstructionsPath: string;
}> {
  const workspace = readWorkspace(options.workspaceRoot);
  const paths = workspace.paths;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destination = options.destDir ?? join(paths.backupsDir, `workspace-${stamp}`);
  const opened = openControlDb(paths.controlDb);
  const manager = openManager(paths, opened.db);
  try {
    const manifest = await backupWorkspace({
      controlDb: opened.db,
      controlDbPath: paths.controlDb,
      manager,
      destDir: destination,
    });
    const recovery = [
      '# Workspace backup recovery',
      '',
      `Source workspace: ${manifest.sourceWorkspaceId}`,
      `Created: ${manifest.createdAt}`,
      `Format version: ${manifest.formatVersion}`,
      '',
      '## Restore',
      '',
      '1. Ensure the live workspace runner is stopped (`platform stop`).',
      '2. Restore into a NEW directory (never overwrite live files):',
      '',
      '   platform workspace restore <this-backup-dir> --directory ./restored-workspace --confirm',
      '',
      '3. Verify: `platform doctor --workspace ./restored-workspace`',
      '4. Start: `platform start --workspace ./restored-workspace`',
      '',
      '## Notes',
      '',
      '- Checksums in backup-manifest.json must match before restore proceeds.',
      '- Tokens and admin keys are NOT in this backup; sessions must be re-created.',
      '- Generated metadata under `.platform-generated` may be regenerated.',
      '',
    ].join('\n');
    const recoveryPath = join(destination, 'RECOVERY.md');
    writeFileSync(recoveryPath, recovery, { mode: 0o600 });
    return { destination, manifest, recoveryInstructionsPath: recoveryPath };
  } finally {
    await manager.closeAll();
    opened.db.close();
  }
}

export function restoreWorkspaceBackup(options: {
  backupDir: string;
  directory: string;
  confirm: boolean;
}): { workspaceDir: string; sourceWorkspaceId: string } {
  if (!options.confirm) {
    throw new PlatformError(
      'PERMISSION_DENIED',
      'workspace restore requires --confirm (never overwrites without explicit confirmation)',
    );
  }
  const report = restoreWorkspace(resolve(options.backupDir), resolve(options.directory));
  const paths = workspacePaths(report.workspaceDir);
  if (!existsSync(paths.workspaceFile)) {
    const control = openDatabase(paths.controlDb, { readOnly: true, wal: false });
    let meta: {
      workspace_id: string;
      environment_id: string;
      name: string | null;
      created_at: string;
    };
    try {
      meta = control
        .prepare(
          'SELECT workspace_id, environment_id, name, created_at FROM workspace_metadata WHERE singleton = 1',
        )
        .get() as typeof meta;
    } finally {
      control.close();
    }
    writeFileSync(
      paths.workspaceFile,
      `${JSON.stringify(
        {
          formatVersion: 1,
          workspaceId: meta.workspace_id,
          environmentId: meta.environment_id,
          createdAt: meta.created_at,
          ...(meta.name ? { name: meta.name } : {}),
        },
        null,
        2,
      )}\n`,
      { mode: 0o644 },
    );
  }
  return {
    workspaceDir: report.workspaceDir,
    sourceWorkspaceId: report.sourceWorkspaceId,
  };
}
