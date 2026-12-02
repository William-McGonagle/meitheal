/**
 * Synthetic relational fixtures for `--data mock` (Phase 14.07).
 *
 * Derives rows from the *deployed* SQLite DDL (column types, CHECK constraints, foreign keys), so
 * generated rows satisfy the schema by construction and every row is additionally verified by
 * inserting it into a scratch in-memory copy of the schema (foreign keys enforced). Rows that the
 * scratch database rejects are dropped and reported — never written to the bundle.
 *
 * Values are deterministic placeholders (stable fake UUIDs derived from alias/table/column/index,
 * `mock-<column>-<n>` text, fixed 2000-01-01 timestamps). No data is read from the source tables,
 * so no real values (PII) can leak. This is not anonymization of anything.
 */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_MOCK_ROWS_PER_TABLE = 3;
const MAX_MOCK_ROWS_PER_TABLE = 100;

type Scalar = string | number | null;
export type MockRow = Record<string, Scalar>;

export interface MockFixtureResult {
  readonly tables: Record<string, MockRow[]>;
  readonly notes: readonly string[];
}

interface ColumnInfo {
  readonly name: string;
  readonly declaredType: string;
  readonly notNull: boolean;
  readonly hasDefault: boolean;
  readonly pk: boolean;
}

interface ForeignKey {
  readonly id: number;
  readonly parentTable: string;
  readonly columns: readonly { readonly from: string; readonly to: string | null }[];
}

type ColumnKind =
  | { readonly kind: 'uuid' }
  | { readonly kind: 'enum'; readonly values: readonly string[] }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'timestamp' }
  | { readonly kind: 'date' }
  | { readonly kind: 'decimal' }
  | { readonly kind: 'json' }
  | { readonly kind: 'integer' }
  | { readonly kind: 'text'; readonly maxLength: number | null };

const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Stable fake UUID (v4-shaped) — identical across runs for the same alias/table/column/index. */
export function mockUuid(alias: string, table: string, column: string, index: number): string {
  const h = createHash('sha256').update(`mock|${alias}|${table}|${column}|${index}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function columnKind(sql: string, column: ColumnInfo): ColumnKind {
  const col = column.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line =
    sql
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith(`"${column.name}" `)) ?? '';
  // Column-line and table-level CHECK constraints both count (length checks are often table-level).
  const scope = `${line}\n${sql}`;
  if (new RegExp(`"${col}" GLOB '\\?{8}-\\?{4}-\\?{4}-\\?{4}-\\?{12}'`).test(scope)) {
    return { kind: 'uuid' };
  }
  const enumMatch = new RegExp(`"${col}"[^)]*IN \\(('(?:[^']|'')*'(?:, '(?:[^']|'')*')*)\\)`).exec(
    scope,
  );
  if (enumMatch?.[1]) {
    const values = [...enumMatch[1].matchAll(/'((?:[^']|'')*)'/g)].map((m) =>
      (m[1] ?? '').replaceAll("''", "'"),
    );
    if (values.length > 0) return { kind: 'enum', values };
  }
  if (new RegExp(`"${col}"[^)]*IN \\(0, 1\\)`).test(scope)) return { kind: 'boolean' };
  if (new RegExp(`length\\("${col}"\\) = 24`).test(scope)) return { kind: 'timestamp' };
  if (new RegExp(`length\\("${col}"\\) = 10`).test(scope)) return { kind: 'date' };
  if (new RegExp(`typeof\\("${col}"\\) = 'text'`).test(scope)) return { kind: 'decimal' };
  if (/json_valid\(/.test(line) || new RegExp(`json_valid\\("${col}"\\)`).test(scope)) {
    return { kind: 'json' };
  }
  if (column.declaredType.toUpperCase() === 'INTEGER') return { kind: 'integer' };
  const max = new RegExp(`length\\("${col}"\\) <= (\\d+)`).exec(scope);
  return { kind: 'text', maxLength: max?.[1] ? Number(max[1]) : null };
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

function valueFor(
  kind: ColumnKind,
  ctx: { alias: string; table: string; column: string; index: number },
): Scalar {
  const { alias, table, column, index } = ctx;
  switch (kind.kind) {
    case 'uuid':
      return mockUuid(alias, table, column, index);
    case 'enum':
      return kind.values[(index - 1) % kind.values.length] ?? null;
    case 'boolean':
      return index % 2;
    case 'timestamp':
      return `2000-01-01T00:00:${pad(index % 60, 2)}.000Z`;
    case 'date':
      return `2000-01-${pad(((index - 1) % 28) + 1, 2)}`;
    case 'decimal':
      return String(index);
    case 'json':
      return JSON.stringify({ mock: true, n: index });
    case 'integer':
      return index;
    case 'text': {
      // Keep placeholders short so tight maxLength CHECKs (e.g. 6) still accept them.
      const text = `m${index}`;
      return kind.maxLength === null ? text : text.slice(0, Math.max(1, kind.maxLength));
    }
  }
}

function quote(name: string): string {
  return `"${name}"`;
}

/** Order tables so parents come before children; tables in a cycle are appended (best effort). */
function orderTables(names: readonly string[], fks: Map<string, ForeignKey[]>): string[] {
  const remaining = new Set(names);
  const ordered: string[] = [];
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((n) =>
        (fks.get(n) ?? []).every((fk) => fk.parentTable === n || !remaining.has(fk.parentTable)),
      )
      .sort();
    if (ready.length === 0) {
      ordered.push(...[...remaining].sort());
      break;
    }
    for (const n of ready) {
      ordered.push(n);
      remaining.delete(n);
    }
  }
  return ordered;
}

/**
 * Generate `rowsPerTable` related placeholder rows per user table in `db` (read-only use).
 * `db` is only read for its schema (`sqlite_master`, `PRAGMA table_info/foreign_key_list`).
 */
export function generateMockFixtures(
  db: DatabaseSync,
  options: { alias: string; rowsPerTable?: number },
): MockFixtureResult {
  const rowsPerTable = Math.min(
    Math.max(1, Math.trunc(options.rowsPerTable ?? DEFAULT_MOCK_ROWS_PER_TABLE)),
    MAX_MOCK_ROWS_PER_TABLE,
  );
  const alias = options.alias;
  const notes: string[] = [];

  const allTables = db
    .prepare(
      `SELECT name, sql FROM sqlite_master
       WHERE type = 'table' AND sql IS NOT NULL AND sql NOT LIKE 'CREATE VIRTUAL%'
         AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
       ORDER BY name`,
    )
    .all() as Array<{ name: string; sql: string }>;
  const sqlByTable = new Map(
    allTables.filter((t) => SAFE_IDENT.test(t.name)).map((t) => [t.name, t.sql]),
  );
  // Internal (`_`-prefixed) tables are never exported; they are still created in the scratch DB so
  // foreign keys that point at them resolve.
  const userTables = [...sqlByTable.keys()].filter((n) => !n.startsWith('_'));

  const columns = new Map<string, ColumnInfo[]>();
  const fks = new Map<string, ForeignKey[]>();
  for (const name of sqlByTable.keys()) {
    const info = db.prepare(`PRAGMA table_info(${quote(name)})`).all() as Array<{
      name: string;
      type: string;
      notnull: number | bigint;
      dflt_value: string | null;
      pk: number | bigint;
    }>;
    columns.set(
      name,
      info.map((c) => ({
        name: c.name,
        declaredType: c.type,
        notNull: Number(c.notnull) === 1,
        hasDefault: c.dflt_value !== null,
        pk: Number(c.pk) > 0,
      })),
    );
    const raw = db.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all() as Array<{
      id: number | bigint;
      seq: number | bigint;
      table: string;
      from: string;
      to: string | null;
    }>;
    const grouped = new Map<number, ForeignKey>();
    for (const r of raw.sort(
      (a, b) => Number(a.id) - Number(b.id) || Number(a.seq) - Number(b.seq),
    )) {
      const id = Number(r.id);
      const existing = grouped.get(id);
      const col = { from: r.from, to: r.to };
      if (existing) {
        grouped.set(id, { ...existing, columns: [...existing.columns, col] });
      } else {
        grouped.set(id, { id, parentTable: r.table, columns: [col] });
      }
    }
    fks.set(name, [...grouped.values()]);
  }

  // Scratch copy of the schema (no data) used to verify every generated row, FKs enforced.
  const scratch = new DatabaseSync(':memory:');
  const tables: Record<string, MockRow[]> = {};
  try {
    scratch.exec('PRAGMA foreign_keys = ON');
    for (const [name, sql] of sqlByTable) {
      try {
        scratch.exec(sql);
      } catch (error) {
        notes.push(
          `mock: could not recreate ${alias}.${name} for validation (${error instanceof Error ? error.message : 'error'}); skipped.`,
        );
        sqlByTable.delete(name);
      }
    }

    for (const table of orderTables(
      userTables.filter((n) => sqlByTable.has(n)),
      fks,
    )) {
      const sql = sqlByTable.get(table)!;
      const cols = columns.get(table) ?? [];
      const tableFks = fks.get(table) ?? [];
      const fkByColumn = new Map<string, { fk: ForeignKey; to: string | null }>();
      for (const fk of tableFks)
        for (const c of fk.columns) fkByColumn.set(c.from, { fk, to: c.to });
      const kinds = new Map(cols.map((c) => [c.name, columnKind(sql, c)]));
      const rows: MockRow[] = [];
      let dropped = 0;

      for (let index = 1; index <= rowsPerTable; index += 1) {
        const row: MockRow = {};
        let skip: string | null = null;
        // One parent row per foreign key, shared by all of its columns (composite FKs stay coherent).
        const parentPick = new Map<number, MockRow | null>();
        for (const fk of tableFks) {
          const pool = fk.parentTable === table ? rows : (tables[fk.parentTable] ?? []);
          parentPick.set(
            fk.id,
            pool.length === 0 ? null : (pool[(index - 1) % pool.length] ?? null),
          );
        }
        for (const col of cols) {
          const link = fkByColumn.get(col.name);
          if (link) {
            const parent = parentPick.get(link.fk.id) ?? null;
            const parentCol =
              link.to ?? (columns.get(link.fk.parentTable) ?? []).find((c) => c.pk)?.name ?? null;
            const value = parent && parentCol ? (parent[parentCol] ?? null) : null;
            if (value === null && col.notNull) {
              skip = `no parent row in ${link.fk.parentTable} for ${col.name}`;
              break;
            }
            row[col.name] = value;
            continue;
          }
          if (col.hasDefault && !col.pk) continue; // e.g. the revision column
          const kind = kinds.get(col.name) ?? { kind: 'text', maxLength: null };
          row[col.name] = valueFor(kind, { alias, table, column: col.name, index });
        }
        if (skip === null) {
          const names = Object.keys(row);
          try {
            scratch
              .prepare(
                `INSERT INTO ${quote(table)} (${names.map(quote).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
              )
              .run(...names.map((n) => row[n] as string | number | null));
            rows.push(row);
            continue;
          } catch (error) {
            skip = error instanceof Error ? error.message : 'insert failed';
          }
        }
        dropped += 1;
        if (dropped === 1) {
          notes.push(
            `mock: ${alias}.${table} row ${index} dropped (${skip}); relations may be incomplete.`,
          );
        }
      }
      tables[table] = rows;
      notes.push(
        `mock: ${alias}.${table} exported ${rows.length} synthetic row(s)${dropped > 0 ? `, ${dropped} dropped` : ''} (placeholder values, no real data).`,
      );
    }
  } finally {
    scratch.close();
  }
  return { tables, notes };
}
