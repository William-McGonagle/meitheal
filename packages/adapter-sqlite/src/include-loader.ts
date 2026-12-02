/**
 * Batched same-database relationship loading (06.05).
 *
 * Strategy: root rows are fetched without JOINs (exact pagination). Related rows are
 * loaded with parameterized `IN (...)` lookups, then nested onto parents. Has-many
 * applies per-parent limit/order in the loader so page boundaries stay exact.
 *
 * Cross-database hops are NOT handled here — the gateway issues separate authorized
 * queries against the target logical database (`resolveRefs` / include orchestration).
 */

import { PlatformError } from '@meitheal/contracts';
import {
  MAX_INCLUDE_ROWS_PER_PARENT,
  MAX_INCLUDE_TOTAL_ROWS,
  MAX_IN_LIST_SIZE,
  fieldIdSchema,
  tableIdSchema,
  type Filter,
  type Include,
  type OrderByItem,
  type Query,
  type ResolvedRelationship,
  type SchemaView,
  type WireLiteral,
  resolveRelationship,
} from '@meitheal/query';
import type { BusinessDatabaseManager } from './business-db.js';
import type { PhysicalSchema } from './physical.js';
import { executeQuery, type ExecuteQueryContext, type QueryRow } from './query-executor.js';

export type IncludeOneResult = {
  readonly cardinality: 'one';
  readonly row: QueryRow | null;
  /** True when a non-null FK did not match a target row (dangling). */
  readonly missing?: true;
};

export type IncludeManyResult = {
  readonly cardinality: 'many';
  readonly rows: QueryRow[];
};

export type IncludeValue = IncludeOneResult | IncludeManyResult;

export type NestedQueryRow = QueryRow & {
  _include?: Record<string, IncludeValue>;
};

export type ResolveRefsEntry = {
  readonly key: WireLiteral;
  readonly row: QueryRow | null;
  readonly missing: boolean;
};

function requireSinglePk(physical: PhysicalSchema, tableId: string): string {
  const table = physical.tables[tableId];
  if (!table || table.primaryKey.length !== 1) {
    throw new PlatformError(
      'CAPABILITY_UNAVAILABLE',
      'relationship loading requires a single-column primary key',
      { details: { capability: 'include.compositePrimaryKey', tableId } },
    );
  }
  return table.primaryKey[0]!;
}

function decodedKey(value: unknown): string {
  if (value === null || value === undefined) return '\0null';
  return String(value);
}

function wireKey(lit: WireLiteral): string {
  if (lit.type === 'null') return '\0null';
  if (lit.type === 'json') return JSON.stringify(lit.value);
  return String(lit.value);
}

function toWireLiteral(value: unknown): WireLiteral {
  if (value === null || value === undefined) return { type: 'null' };
  if (typeof value === 'boolean') return { type: 'boolean', value };
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new PlatformError('VALIDATION_FAILED', 'non-integer number cannot be a ref key');
    }
    return { type: 'integer', value };
  }
  if (typeof value === 'bigint') return { type: 'bigint', value: value.toString() } as WireLiteral;
  if (typeof value === 'string') return { type: 'text', value };
  throw new PlatformError('VALIDATION_FAILED', 'unsupported reference key type');
}

function chunkKeys<T>(keys: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < keys.length; i += size) out.push([...keys.slice(i, i + size)]);
  return out;
}

async function findManyByIn(
  manager: BusinessDatabaseManager,
  databaseAlias: string,
  physical: PhysicalSchema,
  tableId: string,
  fieldId: string,
  values: readonly WireLiteral[],
  options: {
    select?: readonly string[] | undefined;
    filter?: Filter | undefined;
    orderBy?: readonly OrderByItem[] | undefined;
    context: ExecuteQueryContext;
  },
): Promise<QueryRow[]> {
  if (values.length === 0) return [];
  const rows: QueryRow[] = [];
  let total = 0;
  for (const batch of chunkKeys(values, MAX_IN_LIST_SIZE)) {
    const inFilter: Filter = {
      op: 'in',
      field: fieldIdSchema.parse(fieldId),
      values: [...batch],
    };
    const filter: Filter =
      options.filter === undefined ? inFilter : { op: 'and', args: [inFilter, options.filter] };
    const limit = Math.min(
      MAX_INCLUDE_TOTAL_ROWS,
      Math.max(batch.length * MAX_INCLUDE_ROWS_PER_PARENT, batch.length),
    );
    const query: Query = {
      op: 'findMany',
      table: tableIdSchema.parse(tableId),
      filter,
      limit,
      ...(options.select !== undefined
        ? { select: options.select.map((s) => fieldIdSchema.parse(s)) }
        : {}),
      ...(options.orderBy !== undefined ? { orderBy: [...options.orderBy] } : {}),
    };
    const result = await executeQuery(manager, databaseAlias, physical, query, options.context);
    if (result.kind !== 'rows') {
      throw new PlatformError('INTERNAL', 'expected rows from include batch lookup');
    }
    total += result.rows.length;
    if (total > MAX_INCLUDE_TOTAL_ROWS) {
      throw new PlatformError(
        'RESOURCE_EXHAUSTED',
        `include total rows exceeded max ${MAX_INCLUDE_TOTAL_ROWS}`,
        { details: { max: MAX_INCLUDE_TOTAL_ROWS } },
      );
    }
    rows.push(...result.rows);
  }
  return rows;
}

export type AttachIncludesOptions = {
  manager: BusinessDatabaseManager;
  databaseAlias: string;
  physical: PhysicalSchema;
  schemaView: SchemaView;
  sourceTableId: string;
  rows: readonly QueryRow[];
  includes: readonly Include[] | undefined;
  context: ExecuteQueryContext;
  /**
   * Called for each hop before loading. Must throw PERMISSION_DENIED on deny.
   * May return a narrowed ExecuteQueryContext (allowedFields / rowFilter for the target).
   * Cross-db edges should be resolved by the gateway (this loader rejects them).
   */
  authorizeHop: (edge: ResolvedRelationship, include: Include) => ExecuteQueryContext;
};

/**
 * Attach same-db includes onto root rows. Returns nested row copies.
 * Cross-db edges throw CAPABILITY_UNAVAILABLE — gateway must resolve those hops.
 */
export async function attachIncludes(options: AttachIncludesOptions): Promise<NestedQueryRow[]> {
  const { includes, rows } = options;
  if (includes === undefined || includes.length === 0) {
    return rows.map((r) => ({ ...r }));
  }
  return attachIncludesAt(options, options.sourceTableId, rows, includes);
}

async function attachIncludesAt(
  options: AttachIncludesOptions,
  sourceTableId: string,
  rows: readonly QueryRow[],
  includes: readonly Include[],
): Promise<NestedQueryRow[]> {
  const nested: NestedQueryRow[] = rows.map((r) => ({ ...r }));
  for (const include of includes) {
    const edge = resolveRelationship(options.schemaView, sourceTableId as never, include.reference);
    if (edge.kind === 'cross-db') {
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        'cross-database includes must be resolved by the gateway (batched resolveRefs)',
        { details: { capability: 'include.cross-db', reference: include.reference } },
      );
    }
    if (edge.kind === 'platform-user') {
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        'platform-user includes are not supported',
        {
          details: { capability: 'include.platform-user' },
        },
      );
    }
    const hopContext = options.authorizeHop(edge, include);
    if (edge.direction === 'belongs-to') {
      await attachBelongsTo(options, nested, include, edge, hopContext);
    } else {
      await attachHasMany(options, nested, include, edge, hopContext);
    }
  }
  return nested;
}

async function attachBelongsTo(
  options: AttachIncludesOptions,
  nested: NestedQueryRow[],
  include: Include,
  edge: ResolvedRelationship,
  hopContext: ExecuteQueryContext,
): Promise<void> {
  const targetPk = requireSinglePk(options.physical, edge.targetTableId);
  const keys: WireLiteral[] = [];
  const seen = new Set<string>();
  for (const row of nested) {
    const raw = row[edge.fkFieldId];
    if (raw === null || raw === undefined) continue;
    const k = decodedKey(raw);
    if (seen.has(k)) continue;
    seen.add(k);
    keys.push(toWireLiteral(raw));
  }
  // Always fetch the target PK so we can nest by key even when select is narrowed.
  const selectWithPk =
    include.select === undefined
      ? undefined
      : [...new Set([targetPk, ...include.select.map(String)])];
  const found = await findManyByIn(
    options.manager,
    options.databaseAlias,
    options.physical,
    edge.targetTableId,
    targetPk,
    keys,
    {
      select: selectWithPk,
      filter: include.filter,
      orderBy: include.orderBy,
      context: hopContext,
    },
  );
  const byPk = new Map<string, QueryRow>();
  for (const r of found) byPk.set(decodedKey(r[targetPk]), r);

  if (include.include && include.include.length > 0 && found.length > 0) {
    const related = await attachIncludesAt(options, edge.targetTableId, found, include.include);
    byPk.clear();
    for (const r of related) byPk.set(decodedKey(r[targetPk]), r);
  }

  for (const row of nested) {
    const raw = row[edge.fkFieldId];
    const bag = row._include ?? (row._include = {});
    if (raw === null || raw === undefined) {
      bag[edge.reference] = { cardinality: 'one', row: null };
      continue;
    }
    const hit = byPk.get(decodedKey(raw));
    if (hit) bag[edge.reference] = { cardinality: 'one', row: hit };
    else bag[edge.reference] = { cardinality: 'one', row: null, missing: true };
  }
}

async function attachHasMany(
  options: AttachIncludesOptions,
  nested: NestedQueryRow[],
  include: Include,
  edge: ResolvedRelationship,
  hopContext: ExecuteQueryContext,
): Promise<void> {
  const sourcePk = requireSinglePk(options.physical, edge.sourceTableId);
  const parentKeys: WireLiteral[] = [];
  const seen = new Set<string>();
  for (const row of nested) {
    const raw = row[sourcePk];
    if (raw === null || raw === undefined) continue;
    const k = decodedKey(raw);
    if (seen.has(k)) continue;
    seen.add(k);
    parentKeys.push(toWireLiteral(raw));
  }
  const perParent = include.limit ?? MAX_INCLUDE_ROWS_PER_PARENT;
  if (perParent > MAX_INCLUDE_ROWS_PER_PARENT) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `include limit ${perParent} exceeds max ${MAX_INCLUDE_ROWS_PER_PARENT}`,
    );
  }

  const orderBy: OrderByItem[] = [
    { field: edge.fkFieldId, direction: 'asc', nulls: 'first' },
    ...(include.orderBy ?? []),
  ];

  // Always fetch the FK column used for grouping, even when select is narrowed.
  const selectWithFk =
    include.select === undefined
      ? undefined
      : [...new Set([edge.fkFieldId, ...include.select.map(String)])];
  const children = await findManyByIn(
    options.manager,
    options.databaseAlias,
    options.physical,
    edge.targetTableId,
    edge.fkFieldId,
    parentKeys,
    {
      select: selectWithFk,
      filter: include.filter,
      orderBy,
      context: hopContext,
    },
  );

  const grouped = new Map<string, QueryRow[]>();
  for (const child of children) {
    const k = decodedKey(child[edge.fkFieldId]);
    const list = grouped.get(k) ?? [];
    if (list.length < perParent) list.push(child);
    grouped.set(k, list);
  }

  const kept = [...grouped.values()].flat();
  if (include.include && include.include.length > 0 && kept.length > 0) {
    const nestedChildren = await attachIncludesAt(
      options,
      edge.targetTableId,
      kept,
      include.include,
    );
    grouped.clear();
    for (const child of nestedChildren) {
      const k = decodedKey(child[edge.fkFieldId]);
      const list = grouped.get(k) ?? [];
      list.push(child);
      grouped.set(k, list);
    }
  }

  for (const row of nested) {
    const bag = row._include ?? (row._include = {});
    const k = decodedKey(row[sourcePk]);
    bag[edge.reference] = { cardinality: 'many', rows: grouped.get(k) ?? [] };
  }
}

/**
 * Batch-resolve FK keys against a target table in one physical schema / DB.
 * Dangling keys return `missing: true` with `row: null` (never silently omitted).
 *
 * Race note: resolution is not a cross-file snapshot — concurrent writes in the
 * target database may make a key appear/disappear between batches.
 */
export async function resolveRefsInDatabase(
  manager: BusinessDatabaseManager,
  databaseAlias: string,
  physical: PhysicalSchema,
  targetTableId: string,
  keys: readonly WireLiteral[],
  options: {
    select?: readonly string[] | undefined;
    context: ExecuteQueryContext;
  },
): Promise<ResolveRefsEntry[]> {
  const pk = requireSinglePk(physical, targetTableId);
  const nonNull = keys.filter((k) => k.type !== 'null');
  const selectWithPk =
    options.select === undefined ? undefined : [...new Set([pk, ...options.select.map(String)])];
  const found = await findManyByIn(manager, databaseAlias, physical, targetTableId, pk, nonNull, {
    select: selectWithPk,
    context: options.context,
  });
  const byPk = new Map<string, QueryRow>();
  for (const r of found) byPk.set(decodedKey(r[pk]), r);

  return keys.map((key) => {
    if (key.type === 'null') return { key, row: null, missing: false };
    const hit = byPk.get(wireKey(key)) ?? null;
    return { key, row: hit, missing: hit === null };
  });
}
