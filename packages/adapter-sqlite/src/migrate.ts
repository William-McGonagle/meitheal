import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';

export interface Migration {
  /** Sortable, unique, immutable once released, e.g. "0001_init". */
  id: string;
  sql: string;
}

export interface MigrationState {
  applied: string[];
  pending: string[];
}

/** Test-only failure injection for crash-consistency (never reachable from HTTP/CLI). */
export interface MigrateTestHooks {
  /** Throw before applying this migration id (transaction not started). */
  readonly failBeforeMigration?: string;
  /** Throw after SQL + journal insert, before COMMIT (forces rollback). */
  readonly failBeforeCommit?: string;
  /** Throw after COMMIT of this migration (simulates kill between migrations). */
  readonly failAfterCommit?: string;
  /** Simulate ENOSPC / disk-full during the named migration. */
  readonly failDiskFullOn?: string;
}

export function migrationChecksum(sql: string): string {
  return `sha256:${createHash('sha256').update(sql, 'utf8').digest('hex')}`;
}

const JOURNAL_DDL = `CREATE TABLE IF NOT EXISTS _migrations (
  id TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
) STRICT`;

function assertWellFormed(migrations: readonly Migration[]): void {
  const seen = new Set<string>();
  let previous = '';
  for (const m of migrations) {
    if (!/^\d{4}_[a-z0-9_]+$/.test(m.id)) {
      throw new PlatformError('INTERNAL', `Malformed migration id: ${m.id}`);
    }
    if (seen.has(m.id) || m.id <= previous) {
      throw new PlatformError('INTERNAL', `Migration ids must be unique and ascending: ${m.id}`);
    }
    seen.add(m.id);
    previous = m.id;
  }
}

/**
 * Inspect a database against the known migration list without changing it (except creating the journal).
 * Refuses databases that are newer than this runner (unknown applied ids), have gaps, or have drifted
 * checksums: those are never silently "repaired".
 */
export function migrationState(db: DatabaseSync, migrations: readonly Migration[]): MigrationState {
  assertWellFormed(migrations);
  db.exec(JOURNAL_DDL);
  const rows = db
    .prepare('SELECT id, checksum FROM _migrations ORDER BY id')
    .all() as unknown as Array<{ id: string; checksum: string }>;
  const known = new Map(migrations.map((m) => [m.id, m]));
  for (const row of rows) {
    const m = known.get(row.id);
    if (!m) {
      throw new PlatformError(
        'CONFLICT',
        'Database was migrated by a newer runner; upgrade the runner (no downgrade is attempted)',
        { details: { reason: 'newer-database', migration: row.id } },
      );
    }
    if (migrationChecksum(m.sql) !== row.checksum) {
      throw new PlatformError(
        'CONFLICT',
        'Applied migration differs from its recorded checksum (drift)',
        {
          details: { reason: 'drift', migration: row.id },
        },
      );
    }
  }
  const applied = rows.map((r) => r.id);
  const expectedPrefix = migrations.slice(0, applied.length).map((m) => m.id);
  if (applied.some((id, i) => id !== expectedPrefix[i])) {
    throw new PlatformError(
      'CONFLICT',
      'Applied migrations are not a contiguous prefix of the known list',
      {
        details: { reason: 'gap' },
      },
    );
  }
  return { applied, pending: migrations.slice(applied.length).map((m) => m.id) };
}

function diskFullError(): NodeJS.ErrnoException {
  const err = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
  err.code = 'ENOSPC';
  err.errno = -28;
  return err;
}

/** Apply pending migrations in order. Each runs in its own transaction together with its journal row. */
export function migrate(
  db: DatabaseSync,
  migrations: readonly Migration[],
  now: () => Date = () => new Date(),
  testHooks?: MigrateTestHooks,
): MigrationState {
  const state = migrationState(db, migrations);
  for (const id of state.pending) {
    const m = migrations.find((x) => x.id === id) as Migration;
    if (testHooks?.failBeforeMigration === m.id) {
      throw new PlatformError('INTERNAL', `Injected failure before migration ${m.id}`, {
        details: { migration: m.id, injected: 'failBeforeMigration' },
      });
    }
    if (testHooks?.failDiskFullOn === m.id) {
      throw new PlatformError('RESOURCE_EXHAUSTED', `Migration ${m.id} failed: disk full`, {
        details: { migration: m.id, reason: 'disk-full', code: 'ENOSPC' },
        cause: diskFullError(),
      });
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(m.sql);
      db.prepare('INSERT INTO _migrations (id, checksum, applied_at) VALUES (?, ?, ?)').run(
        m.id,
        migrationChecksum(m.sql),
        now().toISOString(),
      );
      const violations = db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length > 0) {
        throw new PlatformError('INTERNAL', 'Migration left foreign key violations');
      }
      if (testHooks?.failBeforeCommit === m.id) {
        throw new PlatformError('INTERNAL', `Injected failure before commit of ${m.id}`, {
          details: { migration: m.id, injected: 'failBeforeCommit' },
        });
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (error instanceof PlatformError) throw error;
      throw new PlatformError('INTERNAL', `Migration ${m.id} failed`, {
        details: { migration: m.id },
        cause: error,
      });
    }
    if (testHooks?.failAfterCommit === m.id) {
      throw new PlatformError('INTERNAL', `Injected failure after commit of ${m.id}`, {
        details: { migration: m.id, injected: 'failAfterCommit' },
      });
    }
  }
  return migrationState(db, migrations);
}
