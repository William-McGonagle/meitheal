/**
 * Control-DB upgrade path (Phase 17.08): diagnose compatibility, backup before applying
 * pending migrations, refuse newer-than-supported / drift without silent repair.
 */
import { mkdirSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { backup as sqliteBackup, type DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import { controlMigrations } from './control-migrations.js';
import { openDatabase } from './driver.js';
import {
  migrate,
  migrationState,
  type Migration,
  type MigrationState,
  type MigrateTestHooks,
} from './migrate.js';

/** Latest shipped control migration id — the schema version this runner supports. */
export const CONTROL_SCHEMA_VERSION: string =
  controlMigrations[controlMigrations.length - 1]?.id ?? '0000_none';

export type ControlCompatKind =
  'current' | 'needs-upgrade' | 'newer-than-supported' | 'drift' | 'gap' | 'empty';

export interface ControlDiagnosis {
  readonly kind: ControlCompatKind;
  readonly supportedVersion: string;
  readonly applied: readonly string[];
  readonly pending: readonly string[];
  readonly message: string;
  readonly details?: Record<string, unknown>;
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
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    const row = db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number | bigint };
    counts[name] = Number(row.n);
  }
  return counts;
}

/**
 * Read-only compatibility diagnosis. Never migrates. Maps structured migration refusals
 * to a stable `kind` for CLI/doctor/upgrade.
 */
export function diagnoseControlDb(
  path: string,
  migrations: readonly Migration[] = controlMigrations,
): ControlDiagnosis {
  const supportedVersion = migrations[migrations.length - 1]?.id ?? '0000_none';
  if (!existsSync(path)) {
    return {
      kind: 'empty',
      supportedVersion,
      applied: [],
      pending: migrations.map((m) => m.id),
      message: 'Control database does not exist yet (will be created on init/start)',
    };
  }
  const db = openDatabase(path, { readOnly: true });
  try {
    const exists = db
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='_migrations'")
      .get();
    if (!exists) {
      return {
        kind: 'needs-upgrade',
        supportedVersion,
        applied: [],
        pending: migrations.map((m) => m.id),
        message: 'Control database has no migration journal; upgrade required',
      };
    }
    try {
      const state = migrationState(db, migrations);
      if (state.pending.length === 0) {
        return {
          kind: 'current',
          supportedVersion,
          applied: state.applied,
          pending: [],
          message: `Control database is current (${state.applied.length} migrations, ${supportedVersion})`,
        };
      }
      return {
        kind: 'needs-upgrade',
        supportedVersion,
        applied: state.applied,
        pending: state.pending,
        message: `Control database needs ${state.pending.length} migration(s); run platform upgrade`,
        details: { pending: [...state.pending] },
      };
    } catch (error) {
      if (error instanceof PlatformError && error.code === 'CONFLICT') {
        const reason = (error.details as { reason?: string } | undefined)?.reason;
        if (reason === 'newer-database') {
          return {
            kind: 'newer-than-supported',
            supportedVersion,
            applied: [],
            pending: [],
            message: error.message,
            details: {
              reason: 'newer-database',
              ...(error.details ?? {}),
              supportedVersion,
            },
          };
        }
        if (reason === 'drift') {
          return {
            kind: 'drift',
            supportedVersion,
            applied: [],
            pending: [],
            message: error.message,
            details: { ...(error.details ?? {}) },
          };
        }
        if (reason === 'gap') {
          return {
            kind: 'gap',
            supportedVersion,
            applied: [],
            pending: [],
            message: error.message,
            details: { ...(error.details ?? {}) },
          };
        }
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

export interface ControlUpgradeOptions {
  readonly path: string;
  /** Directory that will receive `control.sqlite` (must be empty or new). Required when pending work exists. */
  readonly backupDir: string;
  readonly migrations?: readonly Migration[];
  readonly now?: () => Date;
  readonly testHooks?: MigrateTestHooks;
  /** When true, diagnose-only: never mutate. */
  readonly dryRun?: boolean;
}

export interface ControlUpgradeResult {
  readonly diagnosis: ControlDiagnosis;
  readonly backedUp: boolean;
  readonly backupPath: string | null;
  readonly state: MigrationState;
}

/**
 * Online backup of an open control database via `node:sqlite` backup API (never a blind file copy).
 */
export async function backupOpenControlDb(
  db: DatabaseSync,
  destPath: string,
): Promise<{ pages: number; rowCounts: Record<string, number> }> {
  if (existsSync(destPath)) {
    throw new PlatformError('CONFLICT', 'Control backup destination already exists', {
      details: { path: destPath },
    });
  }
  mkdirSync(join(destPath, '..'), { recursive: true, mode: 0o700 });
  const sourceCounts = tableRowCounts(db);
  let pages: number;
  try {
    pages = await sqliteBackup(db, destPath);
  } catch (error) {
    throw new PlatformError('INTERNAL', 'Control database backup failed', { cause: error });
  }
  try {
    chmodSync(destPath, 0o600);
  } catch {
    /* best-effort */
  }
  const copy = openDatabase(destPath, { readOnly: true, wal: false });
  try {
    const row = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
    if (row.integrity_check !== 'ok') {
      throw new PlatformError('INTERNAL', 'Control backup failed integrity_check', {
        details: { result: row.integrity_check },
      });
    }
    const copyCounts = tableRowCounts(copy);
    for (const [table, n] of Object.entries(sourceCounts)) {
      if (copyCounts[table] !== n) {
        throw new PlatformError('INTERNAL', 'Control backup row counts do not match source', {
          details: { table, source: n, copy: copyCounts[table] ?? null },
        });
      }
    }
    return { pages, rowCounts: sourceCounts };
  } finally {
    copy.close();
  }
}

/**
 * Explicit control-DB upgrade: diagnose → refuse unrecoverable states → backup → migrate.
 * Non-destructive: never deletes user data; failing migrations roll back per ADR-0006.
 */
export async function upgradeControlDb(
  options: ControlUpgradeOptions,
): Promise<ControlUpgradeResult> {
  const migrations = options.migrations ?? controlMigrations;
  const diagnosis = diagnoseControlDb(options.path, migrations);

  if (diagnosis.kind === 'newer-than-supported') {
    throw new PlatformError(
      'CONFLICT',
      'Control database was migrated by a newer runner; upgrade the runner (no downgrade is attempted)',
      {
        details: {
          reason: 'newer-database',
          supportedVersion: diagnosis.supportedVersion,
          ...(diagnosis.details ?? {}),
        },
      },
    );
  }
  if (diagnosis.kind === 'drift' || diagnosis.kind === 'gap') {
    throw new PlatformError('CONFLICT', diagnosis.message, {
      details: { reason: diagnosis.kind, ...(diagnosis.details ?? {}) },
    });
  }
  if (diagnosis.kind === 'current') {
    const db = openDatabase(options.path, { readOnly: true });
    try {
      return {
        diagnosis,
        backedUp: false,
        backupPath: null,
        state: migrationState(db, migrations),
      };
    } finally {
      db.close();
    }
  }
  if (diagnosis.kind === 'empty') {
    return {
      diagnosis,
      backedUp: false,
      backupPath: null,
      state: { applied: [], pending: migrations.map((m) => m.id) },
    };
  }

  if (options.dryRun === true) {
    return {
      diagnosis,
      backedUp: false,
      backupPath: null,
      state: {
        applied: [...diagnosis.applied],
        pending: [...diagnosis.pending],
      },
    };
  }

  mkdirSync(options.backupDir, { recursive: true, mode: 0o700 });
  const backupPath = join(options.backupDir, 'control.sqlite');
  const db = openDatabase(options.path);
  try {
    await backupOpenControlDb(db, backupPath);
    const state = migrate(db, migrations, options.now, options.testHooks);
    return {
      diagnosis,
      backedUp: true,
      backupPath,
      state,
    };
  } finally {
    db.close();
  }
}

/**
 * Open (and create) the control database, backing up automatically when pending migrations exist.
 * Newer-than-supported / drift / gap refuse without mutating.
 */
export async function openControlDbWithUpgrade(
  path: string,
  options: {
    backupDir: string;
    now?: () => Date;
    migrations?: readonly Migration[];
    testHooks?: MigrateTestHooks;
  },
): Promise<{ db: DatabaseSync; state: MigrationState; upgrade: ControlUpgradeResult | null }> {
  const migrations = options.migrations ?? controlMigrations;
  const diagnosis = diagnoseControlDb(path, migrations);

  if (
    diagnosis.kind === 'newer-than-supported' ||
    diagnosis.kind === 'drift' ||
    diagnosis.kind === 'gap'
  ) {
    throw new PlatformError('CONFLICT', diagnosis.message, {
      details: {
        reason: diagnosis.kind === 'newer-than-supported' ? 'newer-database' : diagnosis.kind,
        supportedVersion: diagnosis.supportedVersion,
        ...(diagnosis.details ?? {}),
      },
    });
  }

  if (diagnosis.kind === 'needs-upgrade' && existsSync(path)) {
    const stamp = (options.now ?? (() => new Date()))().toISOString().replace(/[:.]/g, '-');
    const backupDir = join(options.backupDir, `control-upgrade-${stamp}`);
    const upgrade = await upgradeControlDb({
      path,
      backupDir,
      migrations,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.testHooks !== undefined ? { testHooks: options.testHooks } : {}),
    });
    const db = openDatabase(path);
    try {
      return { db, state: upgrade.state, upgrade };
    } catch (error) {
      db.close();
      throw error;
    }
  }

  const db = openDatabase(path);
  try {
    const state = migrate(db, migrations, options.now, options.testHooks);
    return { db, state, upgrade: null };
  } catch (error) {
    db.close();
    throw error;
  }
}
