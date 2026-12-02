/**
 * Linked source projects for local development (Phase 14.03).
 *
 * Linked source is NOT an immutable installed release: it is a watched, trusted directory whose
 * subsequent edits may execute after trust is approved. Registry is a workspace-local JSON file
 * (not control-DB) so link/unlink does not require a runner.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { PlatformError } from '@meitheal/contracts';
import type { WorkspacePaths } from '@meitheal/adapter-local';
import { resolveProject } from '@meitheal/compiler';

export const LINKED_APPS_FORMAT = 1 as const;
export const LINKED_APPS_FILE = 'linked-apps.json';

export interface LinkedAppRecord {
  readonly appId: string;
  /** Absolute path to the project root (contains app.ts). */
  readonly sourceDir: string;
  /** Relative path from workspace root when the source lives inside the workspace. */
  readonly relativePath: string | null;
  readonly trusted: boolean;
  readonly trustNoticeAcknowledged: boolean;
  readonly linkedAt: string;
  readonly linkedBy: string;
}

export interface LinkedAppsFile {
  readonly formatVersion: typeof LINKED_APPS_FORMAT;
  readonly apps: readonly LinkedAppRecord[];
}

function linkedAppsPath(paths: WorkspacePaths): string {
  return `${paths.stateDir}/${LINKED_APPS_FILE}`;
}

function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best-effort */
  }
  renameSync(tmp, path);
}

export function readLinkedApps(paths: WorkspacePaths): LinkedAppsFile {
  const file = linkedAppsPath(paths);
  if (!existsSync(file)) {
    return { formatVersion: LINKED_APPS_FORMAT, apps: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new PlatformError('VALIDATION_FAILED', 'linked-apps.json is not valid JSON', {
      cause: error,
    });
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (parsed as { formatVersion?: unknown }).formatVersion !== LINKED_APPS_FORMAT ||
    !Array.isArray((parsed as { apps?: unknown }).apps)
  ) {
    throw new PlatformError('VALIDATION_FAILED', 'linked-apps.json has an unsupported format');
  }
  return parsed as LinkedAppsFile;
}

export function writeLinkedApps(paths: WorkspacePaths, file: LinkedAppsFile): void {
  atomicWriteJson(linkedAppsPath(paths), file);
}

export function listLinkedApps(paths: WorkspacePaths): readonly LinkedAppRecord[] {
  return readLinkedApps(paths).apps;
}

export function getLinkedApp(paths: WorkspacePaths, appId: string): LinkedAppRecord | undefined {
  return listLinkedApps(paths).find((a) => a.appId === appId);
}

function relFromWorkspace(workspaceRoot: string, absDir: string): string | null {
  const rel = relative(resolve(workspaceRoot), absDir);
  if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

export interface LinkAppInput {
  paths: WorkspacePaths;
  sourceDir: string;
  /** Required: caller must pass --trust after reading the trust notice. */
  trust: boolean;
  linkedBy?: string;
  /** Optional override when the project is not yet extractable; normally derived from app.ts. */
  appId?: string;
  now?: Date;
}

export interface LinkAppResult {
  readonly record: LinkedAppRecord;
  readonly trustNotice: string;
  readonly created: boolean;
}

export const LINK_TRUST_NOTICE =
  'Trusting a watched directory permits subsequent code edits in that directory to execute ' +
  'during `platform dev` after rebuild. Linked source is NOT equivalent to an immutable installed release. ' +
  'Pass --trust only for directories you control.';

/**
 * Register a local source directory. Never executes app.ts here — appId comes from resolveProject
 * layout + optional override; full extract happens on build/dev with explicit trust.
 */
export function linkApp(input: LinkAppInput): LinkAppResult {
  if (!input.trust) {
    throw new PlatformError(
      'PERMISSION_DENIED',
      `explicit --trust is required to link source. ${LINK_TRUST_NOTICE}`,
    );
  }
  const abs = resolve(input.sourceDir);
  if (!existsSync(abs)) {
    throw new PlatformError('NOT_FOUND', `Source directory not found: ${abs}`);
  }
  let project;
  try {
    project = resolveProject(abs);
  } catch (error) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `Not a platform app project: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const appId = input.appId ?? inferAppIdFromPackage(project.rootDir);
  if (!appId) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      'Cannot determine app id; pass --id <appId> or set package.json name / app.ts id',
    );
  }

  const existing = readLinkedApps(input.paths);
  const record: LinkedAppRecord = {
    appId,
    sourceDir: abs,
    relativePath: relFromWorkspace(input.paths.root, abs),
    trusted: true,
    trustNoticeAcknowledged: true,
    linkedAt: (input.now ?? new Date()).toISOString(),
    linkedBy: input.linkedBy ?? 'cli',
  };
  const without = existing.apps.filter((a) => a.appId !== appId && a.sourceDir !== abs);
  const created = !existing.apps.some((a) => a.appId === appId);
  writeLinkedApps(input.paths, { formatVersion: LINKED_APPS_FORMAT, apps: [...without, record] });
  return { record, trustNotice: LINK_TRUST_NOTICE, created };
}

export function unlinkApp(paths: WorkspacePaths, appIdOrPath: string): LinkedAppRecord {
  const existing = readLinkedApps(paths);
  const abs = resolve(appIdOrPath);
  const idx = existing.apps.findIndex(
    (a) => a.appId === appIdOrPath || a.sourceDir === abs || a.relativePath === appIdOrPath,
  );
  if (idx < 0) {
    throw new PlatformError('NOT_FOUND', `No linked app matching "${appIdOrPath}"`);
  }
  const [removed] = existing.apps.slice(idx, idx + 1);
  writeLinkedApps(paths, {
    formatVersion: LINKED_APPS_FORMAT,
    apps: existing.apps.filter((_, i) => i !== idx),
  });
  return removed!;
}

function inferAppIdFromPackage(rootDir: string): string | undefined {
  const pkgPath = `${rootDir}/package.json`;
  if (!existsSync(pkgPath)) return undefined;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      name?: string;
      platform?: { id?: string };
    };
    if (typeof pkg.platform?.id === 'string' && pkg.platform.id.length > 0) return pkg.platform.id;
    if (typeof pkg.name === 'string' && pkg.name.length > 0) {
      // Drop scope: @acme/notes → notes
      const bare = pkg.name.includes('/') ? pkg.name.split('/').pop()! : pkg.name;
      return bare;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
