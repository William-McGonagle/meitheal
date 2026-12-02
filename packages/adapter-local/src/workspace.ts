import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import {
  EnvironmentId,
  PlatformError,
  SUPPORTED_PROTOCOL_VERSIONS,
  WorkspaceId,
  encodeTimestamp,
  newId,
  wireTimestampSchema,
} from '@meitheal/contracts';
import { inspectControlDb, openControlDb, type MigrationState } from '@meitheal/adapter-sqlite';
import { atomicWriteFile, ensurePrivateDir } from './fs-utils.js';
import { workspacePaths, WORKSPACE_FILE, type WorkspacePaths } from './paths.js';

export const WORKSPACE_FORMAT_VERSION = 1;

export const workspaceFileSchema = z
  .object({
    formatVersion: z.number().int(),
    workspaceId: WorkspaceId,
    /** Opaque protocol scope; the local runner uses this fixed value for its single environment. */
    environmentId: EnvironmentId,
    name: z.string().min(1).max(200).optional(),
    createdAt: wireTimestampSchema,
  })
  .strict();
export type WorkspaceFile = z.infer<typeof workspaceFileSchema>;

/** Exact active pins. Empty until apps/schemas/interfaces are installed by later phases. */
export const lockFileSchema = z
  .object({
    formatVersion: z.literal(1),
    runtime: z.object({ protocol: z.string() }).strict(),
    apps: z.record(z.string(), z.string()),
    schemas: z.record(z.string(), z.string()),
    interfaces: z.record(z.string(), z.string()),
  })
  .strict();
export type LockFile = z.infer<typeof lockFileSchema>;

export interface Workspace {
  paths: WorkspacePaths;
  file: WorkspaceFile;
}

const initMarkerSchema = z
  .object({
    workspaceId: WorkspaceId,
    environmentId: EnvironmentId,
    createdAt: wireTimestampSchema,
    name: z.string().optional(),
  })
  .strict();

function readJson(path: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new PlatformError('NOT_FOUND', `${what} not found`, { cause: error });
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new PlatformError('VALIDATION_FAILED', `${what} is not valid JSON`, { cause: error });
  }
}

/** Read and validate a workspace directory. Newer on-disk formats are refused rather than guessed at. */
export function readWorkspace(rootDir: string): Workspace {
  const paths = workspacePaths(rootDir);
  const raw = readJson(paths.workspaceFile, WORKSPACE_FILE);
  const version = (raw as { formatVersion?: unknown } | null)?.formatVersion;
  if (typeof version === 'number' && version > WORKSPACE_FORMAT_VERSION) {
    throw new PlatformError(
      'CONFLICT',
      `Workspace format ${version} is newer than this runner supports`,
      {
        details: { formatVersion: version, supported: WORKSPACE_FORMAT_VERSION },
      },
    );
  }
  const parsed = workspaceFileSchema.safeParse(raw);
  if (!parsed.success || parsed.data.formatVersion !== WORKSPACE_FORMAT_VERSION) {
    throw new PlatformError('VALIDATION_FAILED', `${WORKSPACE_FILE} is invalid`, {
      details: {
        issues: parsed.success
          ? ['unsupported formatVersion']
          : parsed.error.issues.slice(0, 10).map((i) => `${i.path.join('.')}: ${i.message}`),
      },
    });
  }
  return { paths, file: parsed.data };
}

export function readLockFile(rootDir: string): LockFile {
  const paths = workspacePaths(rootDir);
  const parsed = lockFileSchema.safeParse(readJson(paths.lockFile, 'platform.lock.json'));
  if (!parsed.success)
    throw new PlatformError('VALIDATION_FAILED', 'platform.lock.json is invalid');
  return parsed.data;
}

/** Walk up from `startDir` to the nearest directory containing a workspace file. */
export function discoverWorkspaceRoot(startDir: string): string | undefined {
  let dir = resolve(startDir);
  for (;;) {
    if (existsSync(workspacePaths(dir).workspaceFile)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Resolve the workspace to operate on. An explicit directory is used as-is (no walking up, never guessed);
 * otherwise discover from cwd.
 */
export function resolveWorkspaceRoot(options: {
  explicit?: string | undefined;
  cwd: string;
}): string {
  if (options.explicit !== undefined) {
    const root = resolve(options.cwd, options.explicit);
    if (!existsSync(workspacePaths(root).workspaceFile)) {
      throw new PlatformError(
        'NOT_FOUND',
        `No workspace at ${root} (missing ${WORKSPACE_FILE}); run "platform init"`,
      );
    }
    return root;
  }
  const found = discoverWorkspaceRoot(options.cwd);
  if (!found) {
    throw new PlatformError(
      'NOT_FOUND',
      `No workspace found from ${options.cwd}; run "platform init" or pass --workspace`,
    );
  }
  return found;
}

export interface InitOptions {
  name?: string | undefined;
  now?: () => Date;
}

export interface InitResult {
  workspace: Workspace;
  /** True when an interrupted initialization was completed. */
  recovered: boolean;
}

/**
 * Initialize a workspace atomically and recoverably.
 *
 * Commit point: `platform.workspace.json` is written last. Before it exists the directory is "initializing",
 * identified by `.platform/init-in-progress.json`; re-running init resumes with the same IDs. Unknown existing
 * state (e.g. a control database with no marker) is never adopted or overwritten.
 */
export function initWorkspace(rootDir: string, options: InitOptions = {}): InitResult {
  const now = options.now ?? (() => new Date());
  const paths = workspacePaths(rootDir);
  ensurePrivateDir(paths.root);
  const markerExists = existsSync(paths.initMarker);

  if (existsSync(paths.workspaceFile)) {
    if (!markerExists) {
      throw new PlatformError('CONFLICT', `Workspace already initialized at ${paths.root}`);
    }
    // Crashed after the commit point but before cleanup: verify, then finish cleanup.
    const workspace = readWorkspace(paths.root);
    inspectControlDb(paths.controlDb);
    rmSync(paths.initMarker, { force: true });
    return { workspace, recovered: true };
  }

  if (!markerExists && (existsSync(paths.controlDb) || existsSync(paths.databasesDir))) {
    throw new PlatformError(
      'CONFLICT',
      `Found existing platform state in ${paths.stateDir} without a workspace file; refusing to adopt or overwrite it`,
    );
  }

  ensurePrivateDir(paths.stateDir);
  let identity: z.infer<typeof initMarkerSchema>;
  if (markerExists) {
    const parsed = initMarkerSchema.safeParse(readJson(paths.initMarker, 'init marker'));
    if (!parsed.success)
      throw new PlatformError(
        'VALIDATION_FAILED',
        'Interrupted-init marker is corrupt; refusing to continue',
      );
    identity = parsed.data;
  } else {
    identity = {
      workspaceId: newId('ws'),
      environmentId: newId('env'),
      createdAt: encodeTimestamp(now()),
      ...(options.name === undefined ? {} : { name: options.name }),
    };
    atomicWriteFile(paths.initMarker, `${JSON.stringify(identity, null, 2)}\n`);
  }

  for (const dir of [
    paths.databasesDir,
    paths.artifactsDir,
    paths.filesDir,
    paths.stagingDir,
    paths.logsDir,
    paths.backupsDir,
    paths.runDir,
  ]) {
    ensurePrivateDir(dir);
  }
  ensurePrivateDir(paths.appsDir);
  ensurePrivateDir(paths.generatedDir);
  // Keep runtime state out of Git without touching any user-owned .gitignore.
  atomicWriteFile(`${paths.stateDir}/.gitignore`, '*\n', 0o644);

  const { db } = openControlDb(paths.controlDb, now);
  try {
    const existing = db
      .prepare('SELECT workspace_id, environment_id FROM workspace_metadata WHERE singleton = 1')
      .get() as { workspace_id: string; environment_id: string } | undefined;
    if (existing) {
      if (existing.workspace_id !== identity.workspaceId) {
        throw new PlatformError(
          'CONFLICT',
          'Control database belongs to a different workspace; refusing to continue',
        );
      }
    } else {
      db.prepare(
        'INSERT INTO workspace_metadata (singleton, workspace_id, environment_id, format_version, name, created_at) VALUES (1, ?, ?, ?, ?, ?)',
      ).run(
        identity.workspaceId,
        identity.environmentId,
        WORKSPACE_FORMAT_VERSION,
        identity.name ?? null,
        identity.createdAt,
      );
    }
  } finally {
    db.close();
  }

  if (!existsSync(paths.lockFile)) {
    const lock: LockFile = {
      formatVersion: 1,
      runtime: { protocol: SUPPORTED_PROTOCOL_VERSIONS[0] },
      apps: {},
      schemas: {},
      interfaces: {},
    };
    atomicWriteFile(paths.lockFile, `${JSON.stringify(lock, null, 2)}\n`, 0o644);
  }

  const file: WorkspaceFile = {
    formatVersion: WORKSPACE_FORMAT_VERSION,
    workspaceId: identity.workspaceId,
    environmentId: identity.environmentId,
    createdAt: identity.createdAt,
    ...(identity.name === undefined ? {} : { name: identity.name }),
  };
  atomicWriteFile(paths.workspaceFile, `${JSON.stringify(file, null, 2)}\n`, 0o644); // commit point
  rmSync(paths.initMarker, { force: true });
  return { workspace: { paths, file }, recovered: markerExists };
}

export interface WorkspaceStatus {
  root: string;
  workspaceId: string;
  environmentId: string;
  name?: string;
  formatVersion: number;
  createdAt: string;
  control: MigrationState;
  interruptedInit: boolean;
}

/** Read-only status: never creates, migrates or locks anything. */
export function workspaceStatus(rootDir: string): WorkspaceStatus {
  const workspace = readWorkspace(rootDir);
  const { paths, file } = workspace;
  return {
    root: paths.root,
    workspaceId: file.workspaceId,
    environmentId: file.environmentId,
    ...(file.name === undefined ? {} : { name: file.name }),
    formatVersion: file.formatVersion,
    createdAt: file.createdAt,
    control: inspectControlDb(paths.controlDb),
    interruptedInit: existsSync(paths.initMarker),
  };
}
