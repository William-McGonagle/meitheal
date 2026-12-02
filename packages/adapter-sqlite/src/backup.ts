import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, basename } from 'node:path';
import { backup as sqliteBackup } from 'node:sqlite';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import type { BusinessDatabaseManager } from './business-db.js';
import { openDatabase } from './driver.js';
import { listLogicalDatabases, type LogicalDatabase } from './databases.js';
import type { Clock } from './identity.js';

const systemClock: Clock = { now: () => new Date() };
const iso = (d: Date): string => d.toISOString();

export const BACKUP_FORMAT_VERSION = 1;

export interface BackupFileEntry {
  /** Path relative to the backup root, e.g. `control.sqlite` or `databases/db_….sqlite`. */
  path: string;
  sha256: string;
  rowCounts: Record<string, number>;
  pages?: number;
}

export interface BackupManifest {
  formatVersion: number;
  createdAt: string;
  sourceWorkspaceId: string;
  files: BackupFileEntry[];
}

export interface RestoreReport {
  workspaceDir: string;
  sourceWorkspaceId: string;
  filesRestored: number;
  rowCounts: Record<string, Record<string, number>>;
}

function sha256File(path: string): string {
  const hash = createHash('sha256');
  hash.update(readFileSync(path));
  return `sha256:${hash.digest('hex')}`;
}

function tableRowCounts(db: DatabaseSync): Record<string, number> {
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name`,
    )
    .all() as Array<{ name: string }>;
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    // Table names from sqlite_master are trusted; still quote via replace for safety.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    const row = db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number | bigint };
    counts[name] = Number(row.n);
  }
  return counts;
}

function integrityOk(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
  if (row.integrity_check !== 'ok') {
    throw new PlatformError('INTERNAL', 'SQLite integrity_check failed', {
      details: { result: row.integrity_check },
    });
  }
}

function workspaceIdFromControl(controlDb: DatabaseSync): string {
  const row = controlDb
    .prepare(`SELECT workspace_id FROM workspace_metadata WHERE singleton = 1`)
    .get() as { workspace_id: string } | undefined;
  if (!row) {
    throw new PlatformError('NOT_FOUND', 'workspace_metadata row is missing');
  }
  return row.workspace_id;
}

function assertEmptyOrMissingDir(dir: string): void {
  if (!existsSync(dir)) return;
  const st = statSync(dir);
  if (!st.isDirectory()) {
    throw new PlatformError('CONFLICT', 'Restore target exists and is not a directory');
  }
  const entries = readdirSync(dir);
  if (entries.length > 0) {
    throw new PlatformError('CONFLICT', 'Refusing to restore onto a non-empty existing directory', {
      details: { reason: 'target-not-empty' },
    });
  }
}

/**
 * Online per-database backup via `node:sqlite` `backup()` (never a blind file copy of WAL DBs).
 * Verifies integrity_check and compares user-table row counts between source and copy.
 */
export async function backupDatabase(
  manager: BusinessDatabaseManager,
  aliasOrId: string,
  destPath: string,
  options: { alreadyQuiesced?: boolean } = {},
): Promise<{ pages: number; rowCounts: Record<string, number> }> {
  if (existsSync(destPath)) {
    throw new PlatformError('CONFLICT', 'Backup destination already exists');
  }
  mkdirSync(join(destPath, '..'), { recursive: true });

  return manager.withConnectionForBackup(
    aliasOrId,
    async (db) => {
      const sourceCounts = tableRowCounts(db);
      let pages: number;
      try {
        pages = await sqliteBackup(db, destPath);
      } catch (error) {
        throw new PlatformError('INTERNAL', 'Online backup failed', { cause: error });
      }
      try {
        chmodSync(destPath, 0o600);
      } catch {
        /* best-effort */
      }
      const copy = openDatabase(destPath, { readOnly: true, wal: false });
      try {
        integrityOk(copy);
        const copyCounts = tableRowCounts(copy);
        for (const [table, n] of Object.entries(sourceCounts)) {
          if (copyCounts[table] !== n) {
            throw new PlatformError('INTERNAL', 'Backup row counts do not match source', {
              details: { table, source: n, copy: copyCounts[table] ?? null },
            });
          }
        }
        return { pages, rowCounts: sourceCounts };
      } finally {
        copy.close();
      }
    },
    options.alreadyQuiesced === true,
  );
}

export interface BackupWorkspaceOptions {
  controlDb: DatabaseSync;
  /** Absolute path of the open control database file. */
  controlDbPath: string;
  manager: BusinessDatabaseManager;
  destDir: string;
  /** When true (default), acquire every business-DB writer mutex before copying. */
  writeQuiesce?: boolean;
  clock?: Clock;
  /** Logical DBs to include; defaults to all active databases in the registry. */
  databases?: readonly LogicalDatabase[];
}

/**
 * Quiesce writers, backup control DB + every business DB with the online backup API,
 * and write `backup-manifest.json` atomically (temp file + rename).
 */
export async function backupWorkspace(options: BackupWorkspaceOptions): Promise<BackupManifest> {
  const clock = options.clock ?? systemClock;
  const destDir = options.destDir;
  if (existsSync(destDir) && readdirSync(destDir).length > 0) {
    throw new PlatformError('CONFLICT', 'Backup destination must be empty or new');
  }
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(destDir, 'databases'), { recursive: true, mode: 0o700 });

  const logicals =
    options.databases ??
    listLogicalDatabases(options.controlDb).filter((d) => d.status === 'active');
  const aliases = logicals.map((d) => d.alias);
  const sourceWorkspaceId = workspaceIdFromControl(options.controlDb);

  const run = async (): Promise<BackupManifest> => {
    const files: BackupFileEntry[] = [];

    // Control DB
    const controlDest = join(destDir, 'control.sqlite');
    let controlPages: number;
    try {
      controlPages = await sqliteBackup(options.controlDb, controlDest);
    } catch (error) {
      throw new PlatformError('INTERNAL', 'Control database backup failed', { cause: error });
    }
    try {
      chmodSync(controlDest, 0o600);
    } catch {
      /* best-effort */
    }
    const controlCopy = openDatabase(controlDest, { readOnly: true, wal: false });
    try {
      integrityOk(controlCopy);
      const rowCounts = tableRowCounts(controlCopy);
      files.push({
        path: 'control.sqlite',
        sha256: sha256File(controlDest),
        rowCounts,
        pages: controlPages,
      });
    } finally {
      controlCopy.close();
    }

    for (const logical of logicals) {
      const rel = `databases/${logical.filename}`;
      const dest = join(destDir, rel);
      const result = await backupDatabase(options.manager, logical.id, dest, {
        alreadyQuiesced: options.writeQuiesce !== false,
      });
      files.push({
        path: rel,
        sha256: sha256File(dest),
        rowCounts: result.rowCounts,
        pages: result.pages,
      });
    }

    const manifest: BackupManifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      createdAt: iso(clock.now()),
      sourceWorkspaceId,
      files,
    };
    const manifestPath = join(destDir, 'backup-manifest.json');
    const tmp = `${manifestPath}.${randomBytes(8).toString('hex')}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, manifestPath);
    return manifest;
  };

  if (options.writeQuiesce === false) return run();
  return options.manager.withWritersQuiesced(run, aliases);
}

/**
 * Restore a workspace backup into a NEW directory. Verifies manifest checksums and
 * integrity_check in a temp directory, then atomically renames into place.
 */
export function restoreWorkspace(backupDir: string, newWorkspaceDir: string): RestoreReport {
  assertEmptyOrMissingDir(newWorkspaceDir);

  const manifestPath = join(backupDir, 'backup-manifest.json');
  if (!existsSync(manifestPath)) {
    throw new PlatformError('NOT_FOUND', 'backup-manifest.json is missing');
  }
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
  } catch (error) {
    throw new PlatformError('VALIDATION_FAILED', 'Invalid backup manifest JSON', {
      cause: error,
    });
  }
  if (manifest.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new PlatformError('CONFLICT', 'Unsupported backup format version', {
      details: { formatVersion: manifest.formatVersion },
    });
  }
  if (!Array.isArray(manifest.files) || typeof manifest.sourceWorkspaceId !== 'string') {
    throw new PlatformError('VALIDATION_FAILED', 'Backup manifest is missing required fields');
  }

  const stagingParent = join(newWorkspaceDir, '..');
  mkdirSync(stagingParent, { recursive: true });
  const staging = join(
    stagingParent,
    `.restore-staging-${basename(newWorkspaceDir)}-${randomBytes(6).toString('hex')}`,
  );
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(join(staging, '.platform', 'databases'), { recursive: true, mode: 0o700 });

  const rowCounts: Record<string, Record<string, number>> = {};

  try {
    for (const file of manifest.files) {
      if (
        typeof file.path !== 'string' ||
        file.path.includes('..') ||
        file.path.startsWith('/') ||
        !/^(control\.sqlite|databases\/[A-Za-z0-9_.-]+\.sqlite)$/.test(file.path)
      ) {
        throw new PlatformError('VALIDATION_FAILED', 'Invalid path in backup manifest', {
          details: { path: file.path },
        });
      }
      const src = join(backupDir, file.path);
      if (!existsSync(src)) {
        throw new PlatformError('NOT_FOUND', 'Backup file listed in manifest is missing', {
          details: { path: file.path },
        });
      }
      const digest = sha256File(src);
      if (digest !== file.sha256) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          'Backup file checksum does not match manifest',
          { details: { path: file.path, reason: 'checksum-mismatch' } },
        );
      }

      const dest =
        file.path === 'control.sqlite'
          ? join(staging, '.platform', 'control.sqlite')
          : join(staging, '.platform', file.path);
      mkdirSync(join(dest, '..'), { recursive: true });
      copyFileSync(src, dest);
      try {
        chmodSync(dest, 0o600);
      } catch {
        /* best-effort */
      }

      const db = openDatabase(dest, { readOnly: true, wal: false });
      try {
        integrityOk(db);
        const counts = tableRowCounts(db);
        for (const [table, n] of Object.entries(file.rowCounts ?? {})) {
          if (counts[table] !== n) {
            throw new PlatformError(
              'VALIDATION_FAILED',
              'Restored database row counts do not match manifest',
              { details: { path: file.path, table, expected: n, actual: counts[table] ?? null } },
            );
          }
        }
        rowCounts[file.path] = counts;
      } finally {
        db.close();
      }
    }

    // Atomic publish: rename staging → newWorkspaceDir (must not exist / empty).
    assertEmptyOrMissingDir(newWorkspaceDir);
    if (existsSync(newWorkspaceDir)) {
      rmSync(newWorkspaceDir, { recursive: true, force: true });
    }
    renameSync(staging, newWorkspaceDir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }

  return {
    workspaceDir: newWorkspaceDir,
    sourceWorkspaceId: manifest.sourceWorkspaceId,
    filesRestored: manifest.files.length,
    rowCounts,
  };
}
