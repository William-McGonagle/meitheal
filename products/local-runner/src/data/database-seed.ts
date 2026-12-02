/**
 * `database seed` — apply mock/sample/snapshot fixture rows into a logical database (Phase 14.09 / 14.07).
 * Never claims anonymization. Preserves IDs when present; reports truncation/missing relations.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import { getLogicalDatabase, logicalDatabasePath, openDatabase } from '@meitheal/adapter-sqlite';
import { probeRunnerLock, type WorkspacePaths } from '@meitheal/adapter-local';

export type SeedMode = 'mock' | 'sample' | 'snapshot';

export interface SeedReport {
  readonly database: string;
  readonly mode: SeedMode;
  readonly tables: readonly {
    readonly name: string;
    readonly inserted: number;
    readonly truncated: boolean;
    readonly missingRelations: readonly string[];
    /** Rows whose key already exists; existing data is never overwritten. */
    readonly conflicts: readonly string[];
  }[];
  readonly anonymizationClaim: false;
  readonly notes: readonly string[];
}

export interface SeedDatabaseOptions {
  readonly controlDb: DatabaseSync;
  readonly paths: WorkspacePaths;
  readonly alias: string;
  readonly fixturePath: string;
  readonly mode?: SeedMode;
}

const MAX_FIXTURE_BYTES = 8 * 1024 * 1024;
const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

export async function seedDatabaseFromFixture(options: SeedDatabaseOptions): Promise<SeedReport> {
  const logical = getLogicalDatabase(options.controlDb, options.alias);
  if (!logical || logical.status !== 'active') {
    throw new PlatformError('NOT_FOUND', `Unknown or inactive database "${options.alias}"`);
  }
  const abs = resolve(options.fixturePath);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new PlatformError('NOT_FOUND', `Fixture file not found: ${abs}`);
  }
  if (statSync(abs).size > MAX_FIXTURE_BYTES) {
    throw new PlatformError('VALIDATION_FAILED', 'Fixture file is too large');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (error) {
    throw new PlatformError('VALIDATION_FAILED', 'Fixture is not valid JSON', { cause: error });
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PlatformError('VALIDATION_FAILED', 'Fixture must be a JSON object');
  }
  const body = raw as {
    mode?: string;
    anonymizationClaim?: unknown;
    tables?: Record<string, unknown[]>;
    databaseAlias?: string;
  };
  if (body.anonymizationClaim === true) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      'Fixture claims anonymization; sampling alone is not anonymization — refused',
    );
  }
  const mode = (options.mode ?? body.mode ?? 'sample') as SeedMode;
  if (mode !== 'mock' && mode !== 'sample' && mode !== 'snapshot') {
    throw new PlatformError('VALIDATION_FAILED', 'Fixture mode must be mock|sample|snapshot');
  }
  if (body.tables === undefined || typeof body.tables !== 'object' || Array.isArray(body.tables)) {
    throw new PlatformError('VALIDATION_FAILED', 'Fixture must include a tables object');
  }

  const notes: string[] = [
    'anonymizationClaim=false (sampling/mocking is not anonymization)',
    'IDs in fixture rows are preserved when present',
  ];
  if (mode === 'mock' && Object.values(body.tables).every((rows) => rows.length === 0)) {
    notes.push('mock mode with empty tables — schema-only seed (no rows written)');
  }

  if (probeRunnerLock(options.paths).held) {
    throw new PlatformError(
      'CONFLICT',
      'The runner is using this workspace; stop it before seeding so it stays the only writer',
    );
  }

  const tableReports: SeedReport['tables'][number][] = [];
  const db = openDatabase(logicalDatabasePath(options.paths.databasesDir, logical), { wal: true });
  try {
    db.exec('BEGIN IMMEDIATE');
    for (const [table, rows] of Object.entries(body.tables)) {
      if (!SAFE_IDENT.test(table) || table.startsWith('_')) {
        throw new PlatformError('VALIDATION_FAILED', `Unsafe table name in fixture: ${table}`);
      }
      if (!Array.isArray(rows)) {
        throw new PlatformError('VALIDATION_FAILED', `tables.${table} must be an array`);
      }
      const pkCols = (
        db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; pk: number }>
      )
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      let inserted = 0;
      const missingRelations: string[] = [];
      const conflicts: string[] = [];
      for (const row of rows) {
        if (row === null || typeof row !== 'object' || Array.isArray(row)) {
          throw new PlatformError('VALIDATION_FAILED', `Invalid row in ${table}`);
        }
        const record = row as Record<string, unknown>;
        const cols = Object.keys(record);
        if (cols.length === 0 || !cols.every((c) => SAFE_IDENT.test(c))) {
          throw new PlatformError('VALIDATION_FAILED', `Invalid columns in ${table}`);
        }
        const sql = `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
        const label =
          pkCols.length > 0 ? pkCols.map((c) => String(record[c] ?? '?')).join('/') : '?';
        try {
          db.prepare(sql).run(...cols.map((c) => record[c] as string | number | bigint | null));
          inserted += 1;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (/FOREIGN KEY/i.test(msg)) missingRelations.push(label);
          else if (/UNIQUE|PRIMARY KEY/i.test(msg)) conflicts.push(label);
          else throw new PlatformError('VALIDATION_FAILED', `Insert into ${table} failed: ${msg}`);
        }
      }
      tableReports.push({ name: table, inserted, truncated: false, missingRelations, conflicts });
      if (missingRelations.length > 0) {
        notes.push(`${table}: ${missingRelations.length} row(s) skipped (missing relation)`);
      }
      if (conflicts.length > 0) {
        notes.push(`${table}: ${conflicts.length} row(s) skipped (existing key kept)`);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // no open transaction
    }
    throw error;
  } finally {
    db.close();
  }

  return {
    database: options.alias,
    mode,
    tables: tableReports,
    anonymizationClaim: false,
    notes,
  };
}
