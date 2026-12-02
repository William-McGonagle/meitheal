import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './driver.js';
import { controlMigrations } from './control-migrations.js';
import { migrate, migrationState, type MigrationState } from './migrate.js';

/** Open (and create if missing) the control database and bring it to the latest schema. */
export function openControlDb(
  path: string,
  now?: () => Date,
): { db: DatabaseSync; state: MigrationState } {
  const db = openDatabase(path);
  try {
    return { db, state: migrate(db, controlMigrations, now) };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Read-only inspection that never migrates (used by `status`/`doctor`). */
export function inspectControlDb(path: string): MigrationState {
  const db = openDatabase(path, { readOnly: true });
  try {
    const exists = db
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='_migrations'")
      .get();
    if (!exists) return { applied: [], pending: controlMigrations.map((m) => m.id) };
    return migrationState(db, controlMigrations);
  } finally {
    db.close();
  }
}
