import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';

export interface OpenOptions {
  readOnly?: boolean;
  /** Milliseconds SQLite waits on a locked database before returning SQLITE_BUSY. */
  busyTimeoutMs?: number;
  /** WAL is the default for data files. The runner lock database must use `false` (rollback journal). */
  wal?: boolean;
}

/**
 * Opens a SQLite file with the platform's mandatory settings: foreign keys enforced, busy timeout,
 * WAL (unless disabled). Files are never opened with in-memory paths: production state is on disk.
 */
export function openDatabase(path: string, options: OpenOptions = {}): DatabaseSync {
  if (path === ':memory:' || path === '' || path.startsWith('file:')) {
    throw new PlatformError('INVALID_REQUEST', 'SQLite databases must be real files on disk');
  }
  const db = new DatabaseSync(path, {
    readOnly: options.readOnly ?? false,
    enableForeignKeyConstraints: true,
    timeout: options.busyTimeoutMs ?? 5000,
  });
  if (!options.readOnly) {
    // SQLite creates files with the process umask. Make them owner-only; its -wal/-shm files inherit the
    // main file's permissions. Best-effort where the OS has no POSIX modes.
    try {
      chmodSync(path, 0o600);
    } catch {
      /* not supported on this platform */
    }
  }
  if (!options.readOnly && options.wal !== false) {
    const row = db.prepare('PRAGMA journal_mode=WAL').get() as { journal_mode: string } | undefined;
    if (row?.journal_mode !== 'wal') {
      db.close();
      throw new PlatformError('INTERNAL', 'Could not enable WAL journal mode');
    }
  }
  return db;
}

/** Run `fn` inside BEGIN IMMEDIATE ... COMMIT; roll back on any error and rethrow. Same-database only. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
