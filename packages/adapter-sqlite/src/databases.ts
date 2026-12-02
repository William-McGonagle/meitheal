import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DatabaseAlias, PlatformError } from '@meitheal/contracts';
import { openDatabase, transaction } from './driver.js';
import type { Clock } from './identity.js';

const systemClock: Clock = { now: () => new Date() };
const iso = (d: Date): string => d.toISOString();

export type LogicalDatabaseStatus = 'active' | 'retired';

export interface LogicalDatabase {
  id: string;
  alias: string;
  filename: string;
  status: LogicalDatabaseStatus;
  createdAt: string;
}

export interface CreateLogicalDatabaseOptions {
  alias: string;
  /** Absolute path to `<workspace>/.platform/databases`. Files are created only here. */
  databasesDir: string;
  clock?: Clock;
}

function audit(
  db: DatabaseSync,
  at: Date,
  action: string,
  outcome: 'success' | 'denied' | 'failure',
  resource: string | null,
  details?: Record<string, unknown>,
): void {
  db.prepare(
    `INSERT INTO audit_records (at, actor_kind, actor_id, action, resource, outcome, details_json)
     VALUES (?, 'system', NULL, ?, ?, ?, ?)`,
  ).run(iso(at), action, resource, outcome, details ? JSON.stringify(details) : null);
}

function newDatabaseId(): string {
  return `db_${randomBytes(16).toString('hex')}`;
}

function parseAlias(alias: string): string {
  const result = DatabaseAlias.safeParse(alias);
  if (!result.success) {
    throw new PlatformError(
      'INVALID_REQUEST',
      'Invalid database alias (aliases are never filesystem paths)',
      { details: { reason: 'alias' } },
    );
  }
  return result.data;
}

function rowToLogical(row: {
  id: string;
  alias: string;
  filename: string;
  status: string;
  created_at: string;
}): LogicalDatabase {
  return {
    id: row.id,
    alias: row.alias,
    filename: row.filename,
    status: row.status as LogicalDatabaseStatus,
    createdAt: row.created_at,
  };
}

/**
 * Register a logical database and create its empty SQLite file under `databasesDir`.
 * Internal id (`db_<hex>`) and filename (`<id>.sqlite`) are never derived from the alias.
 */
export function createLogicalDatabase(
  controlDb: DatabaseSync,
  options: CreateLogicalDatabaseOptions,
): LogicalDatabase {
  const alias = parseAlias(options.alias);
  const clock = options.clock ?? systemClock;
  const databasesDir = options.databasesDir;

  mkdirSync(databasesDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(databasesDir, 0o700);
  } catch {
    /* best-effort on non-POSIX */
  }

  return transaction(controlDb, () => {
    const existing = controlDb
      .prepare('SELECT id FROM logical_databases WHERE alias = ?')
      .get(alias) as { id: string } | undefined;
    if (existing) {
      throw new PlatformError('CONFLICT', 'Database alias already exists', {
        details: { alias },
      });
    }

    const id = newDatabaseId();
    const filename = `${id}.sqlite`;
    const filePath = join(databasesDir, filename);
    // Defense in depth: never allow the resolved path outside databasesDir.
    if (!filePath.startsWith(databasesDir) || filename.includes('..') || filename.includes('/')) {
      throw new PlatformError('INTERNAL', 'Refusing to create database outside databasesDir');
    }

    const at = clock.now();
    const atIso = iso(at);
    controlDb
      .prepare(
        `INSERT INTO logical_databases (id, alias, filename, status, created_at)
         VALUES (?, ?, ?, 'active', ?)`,
      )
      .run(id, alias, filename, atIso);

    const db = openDatabase(filePath);
    db.close();
    try {
      chmodSync(filePath, 0o600);
    } catch {
      /* best-effort */
    }

    audit(controlDb, at, 'database.create', 'success', id, { alias, filename });
    return {
      id,
      alias,
      filename,
      status: 'active' as const,
      createdAt: atIso,
    };
  });
}

export function listLogicalDatabases(controlDb: DatabaseSync): LogicalDatabase[] {
  const rows = controlDb
    .prepare(
      `SELECT id, alias, filename, status, created_at FROM logical_databases
       ORDER BY created_at, alias`,
    )
    .all() as Array<{
    id: string;
    alias: string;
    filename: string;
    status: string;
    created_at: string;
  }>;
  return rows.map(rowToLogical);
}

/** Look up by alias or stable internal id. */
export function getLogicalDatabase(
  controlDb: DatabaseSync,
  aliasOrId: string,
): LogicalDatabase | undefined {
  if (typeof aliasOrId !== 'string' || aliasOrId.length === 0 || aliasOrId.length > 128) {
    return undefined;
  }
  const row = controlDb
    .prepare(
      `SELECT id, alias, filename, status, created_at FROM logical_databases
       WHERE alias = ? OR id = ?`,
    )
    .get(aliasOrId, aliasOrId) as
    | {
        id: string;
        alias: string;
        filename: string;
        status: string;
        created_at: string;
      }
    | undefined;
  return row ? rowToLogical(row) : undefined;
}

/**
 * Mark a logical database retired. Never deletes the SQLite file or control row.
 */
export function retireLogicalDatabase(
  controlDb: DatabaseSync,
  aliasOrId: string,
  clock: Clock = systemClock,
): LogicalDatabase {
  return transaction(controlDb, () => {
    const current = getLogicalDatabase(controlDb, aliasOrId);
    if (!current) throw new PlatformError('NOT_FOUND', 'Unknown logical database');
    if (current.status === 'retired') return current;
    controlDb
      .prepare(`UPDATE logical_databases SET status = 'retired' WHERE id = ?`)
      .run(current.id);
    audit(controlDb, clock.now(), 'database.retire', 'success', current.id, {
      alias: current.alias,
    });
    return { ...current, status: 'retired' };
  });
}

/** Absolute path for a registered logical database file (alias is never treated as a path). */
export function logicalDatabasePath(databasesDir: string, logical: LogicalDatabase): string {
  const filePath = join(databasesDir, logical.filename);
  if (
    logical.filename.includes('..') ||
    logical.filename.includes('/') ||
    logical.filename.includes('\\')
  ) {
    throw new PlatformError('INTERNAL', 'Invalid logical database filename');
  }
  if (!filePath.startsWith(databasesDir)) {
    throw new PlatformError('INTERNAL', 'Resolved database path escapes databasesDir');
  }
  return filePath;
}
