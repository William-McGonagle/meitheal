/**
 * Execute compiled (or raw AST) queries against a {@link BusinessDatabaseManager}.
 *
 * Writes run inside a single manager transaction (serialized writers). Optional outbox
 * events and idempotency keys share that transaction. Row/field hooks are enforced here;
 * identity is never taken from the query payload.
 *
 * Decimal SUM/AVG: exact fold over canonical TEXT via {@link addDecimals} (scaled integer
 * arithmetic). Decimal MIN/MAX: SQL over scaled integers, converted back to canonical TEXT.
 */

import { PlatformError, canonicalize, digestJson } from '@meitheal/contracts';
import { evaluateRowPredicate, type PredicateContext, type RowPredicate } from '@meitheal/policy';
import {
  encodeCursor,
  type CursorKeyValue,
  type FieldId,
  type Query,
  type TableId,
} from '@meitheal/query';
import type { BusinessDatabaseManager, TransactionContext } from './business-db.js';
import {
  REVISION_COLUMN,
  type PhysicalField,
  type PhysicalSchema,
  type PhysicalTable,
} from './physical.js';
import {
  compileQuery,
  scaledToCanonical,
  type CompiledQuery,
  type CompileQueryOptions,
  type DecimalFoldPlan,
} from './query-compiler.js';
import { quoteIdentifier } from './sql-guard.js';
import { addDecimals, decodeValue, encodeDecimal, type ValueType } from './value-codecs.js';

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

const IDEMPOTENCY_DDL = `
CREATE TABLE IF NOT EXISTS _platform_idempotency (
  key TEXT PRIMARY KEY NOT NULL,
  request_digest TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS _platform_idempotency_expires
  ON _platform_idempotency(expires_at);
`;

export type ExecuteQueryContext = CompileQueryOptions & {
  /** Optional outbox event written in the same transaction as a write. */
  outbox?: { eventType: string; payload: unknown } | undefined;
};

export type QueryRow = Record<string, unknown> & { _platform_rev?: number };

export type ResolveRefsResultEntry = {
  key: unknown;
  row: QueryRow | null;
  missing: boolean;
};

export type ExecuteQueryResult =
  | { kind: 'row'; row: QueryRow | null }
  | { kind: 'rows'; rows: QueryRow[]; nextCursor?: string | undefined }
  | { kind: 'count'; count: number }
  | { kind: 'aggregates'; aggregates: Record<string, unknown> }
  | { kind: 'write'; row: QueryRow | null; revision?: number | undefined }
  | { kind: 'batch'; results: ExecuteQueryResult[] }
  | { kind: 'refs'; refs: ResolveRefsResultEntry[] };

function requireTable(physical: PhysicalSchema, tableId: string): PhysicalTable {
  const table = physical.tables[tableId];
  if (!table) {
    throw new PlatformError('VALIDATION_FAILED', `unknown table "${tableId}"`);
  }
  return table;
}

function requireField(table: PhysicalTable, fieldId: string): PhysicalField {
  const field = table.fields[fieldId];
  if (!field) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `unknown field "${fieldId}" on table "${table.tableId}"`,
    );
  }
  return field;
}

function decodeRow(
  table: PhysicalTable,
  fields: readonly string[],
  raw: Record<string, unknown>,
): QueryRow {
  const out: QueryRow = {};
  for (const fieldId of fields) {
    const field = requireField(table, fieldId);
    const col = field.column;
    out[fieldId] = decodeValue(field.type, raw[col] ?? null);
  }
  const rev = raw[REVISION_COLUMN];
  if (typeof rev === 'bigint') out._platform_rev = Number(rev);
  else if (typeof rev === 'number') out._platform_rev = rev;
  return out;
}

function remapConstraintError(error: unknown): never {
  if (error instanceof PlatformError && error.code === 'INTERNAL') {
    const cause = error.cause;
    const msg =
      cause instanceof Error
        ? cause.message
        : typeof cause === 'object' &&
            cause !== null &&
            'message' in cause &&
            typeof (cause as { message: unknown }).message === 'string'
          ? (cause as { message: string }).message
          : String(cause ?? error.message);
    if (/UNIQUE constraint failed/i.test(msg)) {
      throw new PlatformError('CONFLICT', 'Unique constraint violated', {
        cause: error,
        details: { constraint: 'unique' },
      });
    }
    if (/FOREIGN KEY constraint failed/i.test(msg)) {
      throw new PlatformError('VALIDATION_FAILED', 'Foreign key constraint violated', {
        cause: error,
        details: { constraint: 'foreign_key' },
      });
    }
    if (/CHECK constraint failed/i.test(msg)) {
      throw new PlatformError('VALIDATION_FAILED', 'Check constraint violated', {
        cause: error,
        details: { constraint: 'check' },
      });
    }
  }
  throw error;
}

function wireFromDecoded(field: PhysicalField, value: unknown): CursorKeyValue['value'] {
  if (value === null) return { type: 'null' };
  const wt = field.type.type;
  switch (wt) {
    case 'text':
    case 'enum':
    case 'date':
      return { type: 'text', value: String(value) };
    case 'uuid':
      return { type: 'uuid', value: String(value) };
    case 'integer':
      return { type: 'integer', value: value as number };
    case 'bigint':
      return { type: 'bigint', value: String(value) } as CursorKeyValue['value'];
    case 'decimal':
      return { type: 'decimal', value: String(value) } as CursorKeyValue['value'];
    case 'boolean':
      return { type: 'boolean', value: value as boolean };
    case 'timestamp':
      return { type: 'timestamp', value: String(value) } as CursorKeyValue['value'];
    case 'json':
      return { type: 'json', value: value } as CursorKeyValue['value'];
    default: {
      const _e: never = wt;
      return _e;
    }
  }
}

async function ensureIdempotencyTable(tx: TransactionContext): Promise<void> {
  // CREATE TABLE IF NOT EXISTS is idempotent; gateway allows a single statement —
  // run DDL pieces separately.
  tx.run(
    `CREATE TABLE IF NOT EXISTS _platform_idempotency (
  key TEXT PRIMARY KEY NOT NULL,
  request_digest TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT`,
  );
  tx.run(
    `CREATE INDEX IF NOT EXISTS _platform_idempotency_expires ON _platform_idempotency(expires_at)`,
  );
}

async function lookupIdempotency(
  tx: TransactionContext,
  key: string,
  digest: string,
  nowIso: string,
): Promise<ExecuteQueryResult | undefined> {
  await ensureIdempotencyTable(tx);
  tx.run(`DELETE FROM _platform_idempotency WHERE expires_at < ?`, [nowIso]);
  const row = tx.get(
    `SELECT request_digest, result_json FROM _platform_idempotency WHERE key = ?`,
    [key],
  );
  if (!row) return undefined;
  if (row['request_digest'] !== digest) {
    throw new PlatformError('CONFLICT', 'Idempotency key reused with a different request', {
      details: { idempotencyKey: key },
    });
  }
  return JSON.parse(String(row['result_json'])) as ExecuteQueryResult;
}

async function storeIdempotency(
  tx: TransactionContext,
  key: string,
  digest: string,
  result: ExecuteQueryResult,
  now: Date,
): Promise<void> {
  await ensureIdempotencyTable(tx);
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + IDEMPOTENCY_TTL_MS).toISOString();
  tx.run(
    `INSERT INTO _platform_idempotency (key, request_digest, result_json, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(key) DO NOTHING`,
    [key, digest, canonicalize(result), createdAt, expiresAt],
  );
}

function createVisibleUnderRowFilter(
  query: Extract<Query, { op: 'create' }>,
  rowFilter: RowPredicate | undefined,
  predicateContext: PredicateContext | undefined,
): void {
  if (!rowFilter) return;
  const row: Record<string, unknown> = {};
  for (const [k, lit] of Object.entries(query.data)) {
    if (lit.type === 'null') row[k] = null;
    else if (lit.type === 'json') row[k] = lit.value;
    else row[k] = lit.value;
  }
  if (!evaluateRowPredicate(rowFilter, row, predicateContext ?? {})) {
    throw new PlatformError(
      'PERMISSION_DENIED',
      'Created row would not be visible under the row filter',
    );
  }
}

function divideDecimalAvg(sum: string, count: number, precision: number, scale: number): string {
  if (count <= 0) {
    throw new PlatformError('INTERNAL', 'avg divide by zero');
  }
  // Exact: (sum_scaled) / count, round half-away-from-zero to `scale` fractional digits.
  const canonical = encodeDecimal(sum, precision, scale);
  const neg = canonical.startsWith('-');
  const body = neg ? canonical.slice(1) : canonical;
  const dot = body.indexOf('.');
  const intRaw = dot === -1 ? body : body.slice(0, dot);
  const fracRaw = dot === -1 ? '' : body.slice(dot + 1);
  const fracPadded = (fracRaw + '0'.repeat(scale)).slice(0, scale);
  let scaled = BigInt(`${intRaw}${fracPadded}`.replace(/^0+(?=\d)/, '') || '0');
  if (neg) scaled = -scaled;

  const c = BigInt(count);
  let q = scaled / c;
  const rem = scaled % c;
  const absRem = rem < 0n ? -rem : rem;
  if (absRem * 2n >= c) {
    q += scaled >= 0n ? 1n : -1n;
  }
  return scaledToCanonical(q, precision, scale);
}

async function foldDecimalAggregates(
  manager: BusinessDatabaseManager,
  databaseAlias: string,
  physical: PhysicalSchema,
  table: PhysicalTable,
  query: Extract<Query, { op: 'aggregate' }>,
  plans: readonly DecimalFoldPlan[],
  context: ExecuteQueryContext,
  aggregates: Record<string, unknown>,
): Promise<void> {
  const foldPlans = plans.filter(
    (p): p is Extract<DecimalFoldPlan, { kind: 'fold' }> => p.kind === 'fold',
  );
  if (foldPlans.length === 0) return;

  // One scan: select all fold fields under the same filter/rowFilter.
  const fieldIds = [...new Set(foldPlans.map((p) => p.fieldId))];
  // Unbounded aggregates: page through with keyset on PK.
  const pk = table.primaryKey;
  let cursor: string | undefined;
  const buckets = new Map<
    string,
    { sum: string | null; count: number; plan: Extract<DecimalFoldPlan, { kind: 'fold' }> }
  >();
  for (const plan of foldPlans) {
    buckets.set(plan.alias, { sum: null, count: 0, plan });
  }

  for (;;) {
    const pageQuery: Query = {
      op: 'findMany',
      table: query.table,
      filter: query.filter,
      select: fieldIds as FieldId[],
      limit: 1000,
      orderBy: pk.map((f) => ({
        field: f as FieldId,
        direction: 'asc' as const,
      })),
      ...(cursor !== undefined ? { cursor } : {}),
    };
    const compiled = await compileQuery(pageQuery, physical, {
      rowFilter: context.rowFilter,
      predicateContext: context.predicateContext,
      allowedFields: context.allowedFields,
    });
    if (compiled.shape.kind !== 'findMany') {
      throw new PlatformError('INTERNAL', 'expected findMany for decimal fold');
    }
    const rawRows = await manager.all(databaseAlias, compiled.sql, compiled.params);
    const hasMore = rawRows.length > compiled.shape.limit;
    const page = hasMore ? rawRows.slice(0, compiled.shape.limit) : rawRows;

    for (const raw of page) {
      const decoded = decodeRow(table, fieldIds, raw);
      for (const plan of foldPlans) {
        const v = decoded[plan.fieldId];
        if (v === null || v === undefined) continue;
        const bucket = buckets.get(plan.alias)!;
        bucket.count += 1;
        const asStr = String(v);
        bucket.sum =
          bucket.sum === null
            ? encodeDecimal(asStr, plan.precision, plan.scale)
            : addDecimals(bucket.sum, asStr, plan.precision, plan.scale);
      }
    }

    if (!hasMore || page.length === 0) break;
    const last = decodeRow(table, compiled.shape.fields, page[page.length - 1]!);
    const keys: CursorKeyValue[] = compiled.shape.orderBy.map((o) => {
      const field = requireField(table, o.field);
      return { field: o.field, value: wireFromDecoded(field, last[o.field] ?? null) };
    });
    cursor = await encodeCursor({
      table: query.table,
      filter: compiled.shape.filter,
      orderBy: compiled.shape.orderBy,
      keys,
    });
  }

  for (const [alias, bucket] of buckets) {
    if (bucket.plan.fn === 'sum') {
      aggregates[alias] = bucket.sum;
    } else {
      aggregates[alias] =
        bucket.count === 0 || bucket.sum === null
          ? null
          : divideDecimalAvg(bucket.sum, bucket.count, bucket.plan.precision, bucket.plan.scale);
    }
  }
}

async function readRevision(
  tx: TransactionContext,
  table: PhysicalTable,
  pkField: PhysicalField,
  pkBind: unknown,
): Promise<number | undefined> {
  const row = tx.get(
    `SELECT ${quoteIdentifier(REVISION_COLUMN)} AS r FROM ${quoteIdentifier(table.table)} WHERE ${quoteIdentifier(pkField.column)} = ?`,
    [pkBind],
  );
  if (!row) return undefined;
  const r = row['r'];
  if (typeof r === 'bigint') return Number(r);
  if (typeof r === 'number') return r;
  return undefined;
}

async function fetchRowByPk(
  tx: TransactionContext,
  table: PhysicalTable,
  fields: readonly string[],
  pkField: PhysicalField,
  pkBind: unknown,
): Promise<QueryRow | null> {
  const cols = [
    ...fields.map((f) => quoteIdentifier(requireField(table, f).column)),
    quoteIdentifier(REVISION_COLUMN),
  ];
  const raw = tx.get(
    `SELECT ${cols.join(', ')} FROM ${quoteIdentifier(table.table)} WHERE ${quoteIdentifier(pkField.column)} = ?`,
    [pkBind],
  );
  if (!raw) return null;
  return decodeRow(table, fields, raw);
}

function resolveWriteOutbox(
  query: Extract<Query, { op: 'create' | 'update' | 'delete' }>,
  context: ExecuteQueryContext,
): { eventType: string; payload: unknown } | undefined {
  // Prefer the query AST attachment (app-facing `ctx.db` / wire path); fall back to
  // ExecuteQueryContext for trusted callers that pass outbox separately.
  return query.outbox ?? context.outbox;
}

async function executeWriteInTx(
  tx: TransactionContext,
  manager: BusinessDatabaseManager,
  databaseAlias: string,
  physical: PhysicalSchema,
  query: Extract<Query, { op: 'create' | 'update' | 'delete' }>,
  compiled: CompiledQuery,
  context: ExecuteQueryContext,
  now: Date,
): Promise<ExecuteQueryResult> {
  const idempotencyKey =
    query.op === 'delete' || query.op === 'create' || query.op === 'update'
      ? query.idempotencyKey
      : undefined;

  let digest: string | undefined;
  if (idempotencyKey !== undefined) {
    digest = await digestJson(query);
    const prior = await lookupIdempotency(tx, idempotencyKey, digest, now.toISOString());
    if (prior) return prior;
  }

  if (query.op === 'create') {
    createVisibleUnderRowFilter(query, context.rowFilter, context.predicateContext);
  }

  const table = requireTable(
    physical,
    compiled.shape.kind === 'batch'
      ? query.table
      : 'tableId' in compiled.shape
        ? compiled.shape.tableId
        : query.table,
  );
  const pkField = requireField(table, table.primaryKey[0]!);
  const outbox = resolveWriteOutbox(query, context);

  try {
    if (compiled.shape.kind === 'create') {
      try {
        tx.run(compiled.sql, compiled.params);
      } catch (error) {
        remapConstraintError(error);
      }
      if (outbox) {
        tx.enqueueOutbox(outbox.eventType, outbox.payload);
      }
      const pkBind = compiled.params[compiled.shape.fields.indexOf(pkField.fieldId)];
      const row = await fetchRowByPk(tx, table, table.fieldOrder, pkField, pkBind);
      const result: ExecuteQueryResult = {
        kind: 'write',
        row,
        revision: row?._platform_rev,
      };
      if (idempotencyKey !== undefined && digest !== undefined) {
        await storeIdempotency(tx, idempotencyKey, digest, result, now);
      }
      return result;
    }

    if (compiled.shape.kind === 'update') {
      const pkBind =
        compiled.params[
          // last params: pk, optional rev, optional rowFilter binds — pk is first WHERE bind
          // After SETs: pk is at index = fields.length (rev bump has no param)
          compiled.shape.fields.length
        ];
      const beforeRev = await readRevision(tx, table, pkField, pkBind);
      if (beforeRev === undefined) {
        throw new PlatformError('NOT_FOUND', 'Row not found');
      }
      let changes: number;
      try {
        changes = tx.run(compiled.sql, compiled.params).changes;
      } catch (error) {
        remapConstraintError(error);
      }
      if (changes === 0) {
        if (compiled.shape.expectedRevision !== undefined) {
          throw new PlatformError('CONFLICT', 'Revision mismatch', {
            details: {
              expected: Number(compiled.shape.expectedRevision),
              actual: beforeRev,
            },
          });
        }
        // Row filter may have excluded the row.
        throw new PlatformError('NOT_FOUND', 'Row not found or not visible');
      }
      if (outbox) {
        tx.enqueueOutbox(outbox.eventType, outbox.payload);
      }
      const row = await fetchRowByPk(tx, table, table.fieldOrder, pkField, pkBind);
      const result: ExecuteQueryResult = {
        kind: 'write',
        row,
        revision: row?._platform_rev,
      };
      if (idempotencyKey !== undefined && digest !== undefined) {
        await storeIdempotency(tx, idempotencyKey, digest, result, now);
      }
      return result;
    }

    if (compiled.shape.kind === 'delete') {
      const pkBind = compiled.params[0];
      const beforeRev = await readRevision(tx, table, pkField, pkBind);
      if (beforeRev === undefined) {
        throw new PlatformError('NOT_FOUND', 'Row not found');
      }
      const changes = tx.run(compiled.sql, compiled.params).changes;
      if (changes === 0) {
        if (compiled.shape.expectedRevision !== undefined) {
          throw new PlatformError('CONFLICT', 'Revision mismatch', {
            details: {
              expected: Number(compiled.shape.expectedRevision),
              actual: beforeRev,
            },
          });
        }
        throw new PlatformError('NOT_FOUND', 'Row not found or not visible');
      }
      if (outbox) {
        tx.enqueueOutbox(outbox.eventType, outbox.payload);
      }
      const result: ExecuteQueryResult = { kind: 'write', row: null, revision: beforeRev };
      if (idempotencyKey !== undefined && digest !== undefined) {
        await storeIdempotency(tx, idempotencyKey, digest, result, now);
      }
      return result;
    }
  } catch (error) {
    remapConstraintError(error);
  }

  throw new PlatformError('INTERNAL', 'Unhandled write shape');
}

async function executeCompiled(
  manager: BusinessDatabaseManager,
  databaseAlias: string,
  physical: PhysicalSchema,
  query: Query,
  compiled: CompiledQuery,
  context: ExecuteQueryContext,
): Promise<ExecuteQueryResult> {
  const now = new Date();
  const shape = compiled.shape;

  switch (shape.kind) {
    case 'findById': {
      const table = requireTable(physical, shape.tableId);
      const raw = await manager.get(databaseAlias, compiled.sql, compiled.params);
      if (!raw) return { kind: 'row', row: null };
      return { kind: 'row', row: decodeRow(table, shape.fields, raw) };
    }
    case 'findMany': {
      const table = requireTable(physical, shape.tableId);
      const rawRows = await manager.all(databaseAlias, compiled.sql, compiled.params);
      const hasMore = rawRows.length > shape.limit;
      const page = hasMore ? rawRows.slice(0, shape.limit) : rawRows;
      const rows = page.map((r) => decodeRow(table, shape.fields, r));
      let nextCursor: string | undefined;
      if (hasMore && rows.length > 0) {
        const last = rows[rows.length - 1]!;
        const keys: CursorKeyValue[] = shape.orderBy.map((o) => {
          const field = requireField(table, o.field);
          return { field: o.field, value: wireFromDecoded(field, last[o.field] ?? null) };
        });
        nextCursor = await encodeCursor({
          table: shape.tableId as TableId,
          filter: shape.filter,
          orderBy: shape.orderBy,
          keys,
        });
      }
      const result: ExecuteQueryResult = { kind: 'rows', rows };
      if (nextCursor !== undefined) result.nextCursor = nextCursor;
      return result;
    }
    case 'count': {
      const raw = await manager.get(databaseAlias, compiled.sql, compiled.params);
      const n = raw?.['count'];
      const count = typeof n === 'bigint' ? Number(n) : Number(n ?? 0);
      return { kind: 'count', count };
    }
    case 'aggregate': {
      if (query.op !== 'aggregate') {
        throw new PlatformError('INTERNAL', 'aggregate shape without aggregate query');
      }
      const table = requireTable(physical, query.table);
      let raw: Record<string, unknown> | undefined;
      try {
        raw = await manager.get(databaseAlias, compiled.sql, compiled.params);
      } catch (error) {
        remapConstraintError(error);
      }
      const aggregates: Record<string, unknown> = {};
      for (const alias of shape.aliases) {
        const v = raw?.[alias];
        aggregates[alias] = typeof v === 'bigint' ? v.toString() : (v ?? null);
      }
      for (const plan of shape.decimalFold) {
        if (plan.kind === 'scaledMinMax') {
          const v = raw?.[plan.alias];
          if (v === null || v === undefined) {
            aggregates[plan.alias] = null;
          } else {
            const scaled = typeof v === 'bigint' ? v : BigInt(String(v));
            aggregates[plan.alias] = scaledToCanonical(scaled, plan.precision, plan.scale);
          }
        }
      }
      await foldDecimalAggregates(
        manager,
        databaseAlias,
        physical,
        table,
        query,
        shape.decimalFold,
        context,
        aggregates,
      );
      for (const agg of query.aggregates) {
        if (agg.fn === 'count') {
          const v = aggregates[agg.alias];
          aggregates[agg.alias] =
            typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : Number(v ?? 0);
          continue;
        }
        if (agg.fn === 'min' || agg.fn === 'max') {
          const field = requireField(table, agg.field);
          if (field.type.type === 'decimal') continue;
          const v = aggregates[agg.alias];
          if (v === null) continue;
          aggregates[agg.alias] = decodeValue(field.type, v);
        }
        if (agg.fn === 'sum' && !shape.decimalFold.some((p) => p.alias === agg.alias)) {
          const field = requireField(table, agg.field);
          const v = aggregates[agg.alias];
          if (v === null) continue;
          if (field.type.type === 'bigint') {
            aggregates[agg.alias] = String(v);
          } else if (field.type.type === 'integer') {
            aggregates[agg.alias] = typeof v === 'string' ? Number(v) : Number(v);
          }
        }
      }
      return { kind: 'aggregates', aggregates };
    }
    case 'create':
    case 'update':
    case 'delete': {
      if (query.op !== 'create' && query.op !== 'update' && query.op !== 'delete') {
        throw new PlatformError('INTERNAL', 'write shape mismatch');
      }
      return manager.transaction(databaseAlias, (tx) =>
        executeWriteInTx(tx, manager, databaseAlias, physical, query, compiled, context, now),
      );
    }
    case 'batch': {
      if (query.op !== 'batch') {
        throw new PlatformError('INTERNAL', 'batch shape mismatch');
      }
      const batchItems = shape.items;
      return manager.transaction(databaseAlias, async (tx) => {
        const results: ExecuteQueryResult[] = [];
        for (let i = 0; i < query.items.length; i++) {
          const item = query.items[i]!;
          const itemCompiled = batchItems[i]!;
          // Per-item `outbox` on the AST is honored inside executeWriteInTx; strip
          // context.outbox so a batch-level context attachment is applied once below.
          const result = await executeWriteInTx(
            tx,
            manager,
            databaseAlias,
            physical,
            item,
            itemCompiled,
            { ...context, outbox: undefined },
            now,
          );
          results.push(result);
        }
        if (context.outbox) {
          tx.enqueueOutbox(context.outbox.eventType, context.outbox.payload);
        }
        return { kind: 'batch' as const, results };
      });
    }
    default: {
      const _e: never = shape;
      return _e;
    }
  }
}

/**
 * Compile and execute a query against a logical business database.
 */
export async function executeQuery(
  manager: BusinessDatabaseManager,
  databaseAlias: string,
  physical: PhysicalSchema,
  query: Query,
  context: ExecuteQueryContext = {},
): Promise<ExecuteQueryResult> {
  const compiled = await compileQuery(query, physical, context);
  return executeCompiled(manager, databaseAlias, physical, query, compiled, context);
}

/** Apply hand-written PhysicalSchema DDL (test helper; independent of packages/ddl). */
export async function applyPhysicalSchema(
  manager: BusinessDatabaseManager,
  databaseAlias: string,
  physical: PhysicalSchema,
): Promise<void> {
  for (const table of Object.values(physical.tables)) {
    const colDefs: string[] = [];
    for (const fieldId of table.fieldOrder) {
      const field = table.fields[fieldId];
      if (!field) continue;
      colDefs.push(`${quoteIdentifier(field.column)} ${sqliteTypeAndConstraints(field)}`);
    }
    colDefs.push(`${quoteIdentifier(REVISION_COLUMN)} INTEGER NOT NULL DEFAULT 1`);
    const pk = table.primaryKey.map((f) => quoteIdentifier(requireField(table, f).column));
    colDefs.push(`PRIMARY KEY (${pk.join(', ')})`);
    const sql = `CREATE TABLE ${quoteIdentifier(table.table)} (${colDefs.join(', ')}) STRICT`;
    await manager.run(databaseAlias, sql);
  }
}

function sqliteTypeAndConstraints(field: PhysicalField): string {
  const t = field.type;
  let base: string;
  switch (t.type) {
    case 'integer':
    case 'bigint':
    case 'boolean':
      base = 'INTEGER';
      break;
    default:
      base = 'TEXT';
  }
  const parts: string[] = [base];
  if (!field.nullable && !field.unique) {
    // PK columns get NOT NULL from PRIMARY KEY; still fine to add.
  }
  if (!field.nullable) parts.push('NOT NULL');
  if (field.unique) parts.push('UNIQUE');
  if (t.type === 'boolean') {
    parts.push(`CHECK (${quoteIdentifier(field.column)} IN (0, 1))`);
  }
  if (t.type === 'json') {
    parts.push(`CHECK (json_valid(${quoteIdentifier(field.column)}))`);
  }
  return parts.join(' ');
}

export type { ValueType };
export { IDEMPOTENCY_TTL_MS, IDEMPOTENCY_DDL };
