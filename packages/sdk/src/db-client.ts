/**
 * Portable, name-based data client (06.01). Wraps a {@link FunctionDbHandle} (the runtime's
 * `ctx.db(alias, schema)`) with generated table metadata so application code reads and writes by
 * FRIENDLY names while the wire carries stable table/field ids and tagged literals.
 *
 * - No Node built-ins, no SQLite, no runner imports: this runs unchanged on a hosted runtime.
 * - Encoding is strict: a value that does not match the field's wire kind is refused locally with
 *   VALIDATION_FAILED. The trusted gateway re-validates everything; this is ergonomics, not a boundary.
 * - Identity, policy, schema version and physical mapping are resolved on the SERVER. Nothing here is
 *   derived from, or can override, the caller's identity.
 */

import { PlatformError, type JsonValue } from '@meitheal/contracts';
import type { FunctionDbHandle } from './function-ctx.js';

/** Logical field kinds the generated metadata may carry (mirrors Schema IR field kinds). */
export type DbFieldKind =
  | 'text'
  | 'integer'
  | 'bigint'
  | 'decimal'
  | 'boolean'
  | 'timestamp'
  | 'uuid'
  | 'json'
  | 'enum'
  | 'date';

export interface DbFieldMeta {
  /** Stable field id (e.g. `fld_content`). */
  readonly id: string;
  readonly kind: DbFieldKind;
  readonly nullable: boolean;
}

export interface DbTableMeta {
  /** Stable table id (e.g. `tbl_note`). */
  readonly tableId: string;
  /** Friendly field names of the primary key, in key order. */
  readonly primaryKey: readonly string[];
  /** Friendly field name → field metadata. */
  readonly fields: Readonly<Record<string, DbFieldMeta>>;
}

/** Tagged wire literal (structurally identical to the query AST literal; kept local to stay portable). */
export type DbWireLiteral =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'integer'; readonly value: number }
  | { readonly type: 'bigint'; readonly value: string }
  | { readonly type: 'decimal'; readonly value: string }
  | { readonly type: 'boolean'; readonly value: boolean }
  | { readonly type: 'timestamp'; readonly value: string }
  | { readonly type: 'uuid'; readonly value: string }
  | { readonly type: 'json'; readonly value: JsonValue }
  | { readonly type: 'null' };

/** Revision metadata attached to every decoded row (`_platform_rev` on the wire). */
export interface DbRevision {
  readonly _platformRev?: number;
}

export type DbRow<R> = R & DbRevision;

export interface DbPage<Row> {
  readonly rows: readonly Row[];
  readonly nextCursor?: string;
}

export interface DbWriteResult<Row> {
  /** Null when the caller may write but not read (no row is ever returned beyond read grants). */
  readonly row: Row | null;
  readonly revision?: number;
}

export type DbSortDirection = 'asc' | 'desc';

export interface DbOrderBy<Name extends string> {
  readonly field: Name;
  readonly direction?: DbSortDirection;
  readonly nulls?: 'first' | 'last';
}

export interface DbFindOptions<Name extends string> {
  /** Friendly names. Omitted → every field the caller may read. */
  readonly select?: readonly Name[];
  /** Raw include AST (reference = FK field id). Nested rows stay field-id keyed under `_include`. */
  readonly include?: readonly unknown[];
}

export interface DbFindManyOptions<Where, Name extends string> extends DbFindOptions<Name> {
  /** Equality conjunction by friendly name; `null` means IS NULL. */
  readonly where?: Where;
  /** Raw filter AST over stable field ids (escape hatch for richer operators). */
  readonly filter?: unknown;
  readonly orderBy?: readonly DbOrderBy<Name>[];
  readonly limit?: number;
  readonly cursor?: string;
}

export interface DbCountOptions<Where> {
  readonly where?: Where;
  readonly filter?: unknown;
}

export interface DbWriteOutbox {
  readonly eventType: string;
  readonly payload: JsonValue;
}

export interface DbWriteOptions {
  readonly idempotencyKey?: string;
  /**
   * Same-database transactional outbox: written with the mutation, rolled back together.
   * Prefer this over `ctx.events.emit` when the event must not diverge from the write.
   */
  readonly outbox?: DbWriteOutbox;
}

export interface DbConditionalWriteOptions extends DbWriteOptions {
  /** Succeeds only if the row's revision matches (CONFLICT otherwise). */
  readonly expectedRevision?: number | string;
}

/** Typed table client; generated code instantiates the generics from Record/Create/Patch/Filter. */
export interface DbTableClient<Record_, Create, Patch, Where, Id, Name extends string = string> {
  findById(id: Id, opts?: DbFindOptions<Name>): Promise<DbRow<Record_> | null>;
  findMany(opts?: DbFindManyOptions<Where, Name>): Promise<DbPage<DbRow<Record_>>>;
  create(data: Create, opts?: DbWriteOptions): Promise<DbWriteResult<DbRow<Record_>>>;
  update(
    id: Id,
    patch: Patch,
    opts?: DbConditionalWriteOptions,
  ): Promise<DbWriteResult<DbRow<Record_>>>;
  delete(id: Id, opts?: DbConditionalWriteOptions): Promise<DbWriteResult<DbRow<Record_>>>;
  count(opts?: DbCountOptions<Where>): Promise<number>;
}

function invalid(message: string, details?: Record<string, unknown>): PlatformError {
  return new PlatformError('VALIDATION_FAILED', message, details ? { details } : {});
}

function own<T>(bag: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(bag, key) ? bag[key] : undefined;
}

function requireField(table: DbTableMeta, name: string): DbFieldMeta {
  const field = own(table.fields, name);
  if (field === undefined) throw invalid(`Unknown field "${name}"`, { field: name });
  return field;
}

function isDecimalString(v: string): boolean {
  return /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(v);
}

/** Encode one plain JS value to a tagged wire literal for a field. */
export function encodeDbValue(field: DbFieldMeta, value: unknown, name = field.id): DbWireLiteral {
  if (value === null) {
    if (!field.nullable) throw invalid(`Field "${name}" is not nullable`, { field: name });
    return { type: 'null' };
  }
  const bad = (expected: string): never => {
    throw invalid(`Field "${name}" expects ${expected}`, { field: name, expected });
  };
  switch (field.kind) {
    case 'text':
    case 'enum':
    case 'date':
      return typeof value === 'string' ? { type: 'text', value } : bad('a string');
    case 'uuid':
      return typeof value === 'string' ? { type: 'uuid', value } : bad('a uuid string');
    case 'timestamp':
      return typeof value === 'string'
        ? { type: 'timestamp', value }
        : bad('an ISO timestamp string');
    case 'integer':
      return typeof value === 'number' && Number.isSafeInteger(value)
        ? { type: 'integer', value }
        : bad('a safe integer');
    case 'bigint': {
      if (typeof value === 'bigint') return { type: 'bigint', value: value.toString() };
      if (typeof value === 'string' && /^-?[0-9]+$/.test(value)) return { type: 'bigint', value };
      return bad('a bigint or decimal-integer string');
    }
    case 'decimal':
      // Never accept JS numbers: binary floats cannot represent exact decimals.
      return typeof value === 'string' && isDecimalString(value)
        ? { type: 'decimal', value }
        : bad('an exact decimal string');
    case 'boolean':
      return typeof value === 'boolean' ? { type: 'boolean', value } : bad('a boolean');
    case 'json':
      return value === undefined
        ? bad('a JSON value')
        : { type: 'json', value: value as JsonValue };
  }
}

function decodeKindOk(kind: DbFieldKind, value: unknown): boolean {
  switch (kind) {
    case 'integer':
      return typeof value === 'number';
    case 'boolean':
      return typeof value === 'boolean';
    case 'json':
      return value !== undefined;
    default:
      return typeof value === 'string';
  }
}

/** Decode one wire row (field-id keyed) to a plain object keyed by friendly names. */
export function decodeDbRow<R>(table: DbTableMeta, wire: unknown): DbRow<R> {
  if (wire === null || typeof wire !== 'object' || Array.isArray(wire)) {
    throw new PlatformError('INTERNAL', 'Malformed row from the data gateway');
  }
  const byId = new Map<string, [string, DbFieldMeta]>();
  for (const [name, field] of Object.entries(table.fields)) byId.set(field.id, [name, field]);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(wire as Record<string, unknown>)) {
    if (key === '_platform_rev') {
      if (typeof value === 'number') out['_platformRev'] = value;
      continue;
    }
    if (key === '_include') {
      out['_include'] = value;
      continue;
    }
    const hit = byId.get(key);
    if (hit === undefined) continue; // not part of this generated contract; ignored, never surfaced
    const [name, field] = hit;
    if (value === null) {
      out[name] = null;
      continue;
    }
    if (!decodeKindOk(field.kind, value)) {
      throw new PlatformError('INTERNAL', `Unexpected value shape for field "${name}"`);
    }
    out[name] = value;
  }
  return out as DbRow<R>;
}

function encodeData(
  table: DbTableMeta,
  data: unknown,
  what: string,
): Record<string, DbWireLiteral> {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw invalid(`${what} must be an object`);
  }
  const out: Record<string, DbWireLiteral> = Object.create(null) as Record<string, DbWireLiteral>;
  for (const [name, value] of Object.entries(data as Record<string, unknown>)) {
    if (value === undefined) continue;
    const field = requireField(table, name);
    out[field.id] = encodeDbValue(field, value, name);
  }
  if (Object.keys(out).length === 0) throw invalid(`${what} must set at least one field`);
  return out;
}

type FilterNode = Record<string, unknown>;

function encodeWhere(table: DbTableMeta, where: unknown): FilterNode | undefined {
  if (where === undefined) return undefined;
  if (where === null || typeof where !== 'object' || Array.isArray(where)) {
    throw invalid('where must be an object');
  }
  const nodes: FilterNode[] = [];
  for (const [name, value] of Object.entries(where as Record<string, unknown>)) {
    if (value === undefined) continue;
    const field = requireField(table, name);
    if (value === null) {
      nodes.push({ op: 'isNull', field: field.id });
      continue;
    }
    nodes.push({ op: 'eq', field: field.id, value: encodeDbValue(field, value, name) });
  }
  if (nodes.length === 0) return undefined;
  const [first] = nodes;
  return nodes.length === 1 && first !== undefined ? first : { op: 'and', args: nodes };
}

function combineFilters(a: FilterNode | undefined, b: unknown): FilterNode | undefined {
  if (b === undefined) return a;
  if (b === null || typeof b !== 'object' || Array.isArray(b)) {
    throw invalid('filter must be a filter AST object');
  }
  return a === undefined ? (b as FilterNode) : { op: 'and', args: [a, b as FilterNode] };
}

function singlePk(table: DbTableMeta): DbFieldMeta {
  const [only, ...rest] = table.primaryKey;
  if (only === undefined || rest.length > 0) {
    throw new PlatformError(
      'CAPABILITY_UNAVAILABLE',
      'Point lookups by id require a single-column primary key',
      { details: { capability: 'data.compositePrimaryKey', tableId: table.tableId } },
    );
  }
  return requireField(table, only);
}

function selectIds(
  table: DbTableMeta,
  select: readonly string[] | undefined,
): string[] | undefined {
  if (select === undefined) return undefined;
  return select.map((name) => requireField(table, name).id);
}

function revisionString(rev: number | string | undefined): string | undefined {
  if (rev === undefined) return undefined;
  const s = String(rev);
  if (!/^[0-9]+$/.test(s)) throw invalid('expectedRevision must be a non-negative integer');
  return s;
}

function resultOf(raw: unknown, kind: string): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || (raw as { kind?: unknown }).kind !== kind) {
    throw new PlatformError(
      'INTERNAL',
      `Unexpected result from the data gateway (expected ${kind})`,
    );
  }
  return raw as Record<string, unknown>;
}

function writeResult<R>(table: DbTableMeta, raw: unknown): DbWriteResult<DbRow<R>> {
  const r = resultOf(raw, 'write');
  const row = r['row'] === null || r['row'] === undefined ? null : decodeDbRow<R>(table, r['row']);
  return typeof r['revision'] === 'number' ? { row, revision: r['revision'] } : { row };
}

function opt<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/** Name-based client for ONE table. Prefer {@link createDbClient} / generated `create…Db` factories. */
export function createTableClient<Client>(handle: FunctionDbHandle, table: DbTableMeta): Client {
  const tableId = table.tableId;
  const client = {
    async findById(id: unknown, opts: DbFindOptions<string> = {}) {
      const pk = singlePk(table);
      const select = selectIds(table, opts.select);
      const raw = await handle.execute({
        op: 'findById',
        table: tableId,
        id: encodeDbValue({ ...pk, nullable: false }, id, 'id'),
        ...opt('select', select),
        ...opt('include', opts.include),
      });
      const r = resultOf(raw, 'row');
      return r['row'] === null || r['row'] === undefined ? null : decodeDbRow(table, r['row']);
    },
    async findMany(opts: DbFindManyOptions<unknown, string> = {}) {
      const filter = combineFilters(encodeWhere(table, opts.where), opts.filter);
      const select = selectIds(table, opts.select);
      const orderBy = opts.orderBy?.map((o) => ({
        field: requireField(table, o.field).id,
        direction: o.direction ?? 'asc',
        ...opt('nulls', o.nulls),
      }));
      const raw = await handle.execute({
        op: 'findMany',
        table: tableId,
        ...opt('filter', filter),
        ...opt('orderBy', orderBy),
        ...opt('select', select),
        ...opt('include', opts.include),
        ...opt('limit', opts.limit),
        ...opt('cursor', opts.cursor),
      });
      const r = resultOf(raw, 'rows');
      const rows = (r['rows'] as unknown[]).map((row) => decodeDbRow(table, row));
      return typeof r['nextCursor'] === 'string' ? { rows, nextCursor: r['nextCursor'] } : { rows };
    },
    async create(data: unknown, opts: DbWriteOptions = {}) {
      const raw = await handle.execute({
        op: 'create',
        table: tableId,
        data: encodeData(table, data, 'data'),
        ...opt('idempotencyKey', opts.idempotencyKey),
        ...opt('outbox', opts.outbox),
      });
      return writeResult(table, raw);
    },
    async update(id: unknown, patch: unknown, opts: DbConditionalWriteOptions = {}) {
      const pk = singlePk(table);
      const raw = await handle.execute({
        op: 'update',
        table: tableId,
        id: encodeDbValue({ ...pk, nullable: false }, id, 'id'),
        // The AST names the write payload `data` for both create and update.
        data: encodeData(table, patch, 'patch'),
        ...opt('expectedRevision', revisionString(opts.expectedRevision)),
        ...opt('idempotencyKey', opts.idempotencyKey),
        ...opt('outbox', opts.outbox),
      });
      return writeResult(table, raw);
    },
    async delete(id: unknown, opts: DbConditionalWriteOptions = {}) {
      const pk = singlePk(table);
      const raw = await handle.execute({
        op: 'delete',
        table: tableId,
        id: encodeDbValue({ ...pk, nullable: false }, id, 'id'),
        ...opt('expectedRevision', revisionString(opts.expectedRevision)),
        ...opt('idempotencyKey', opts.idempotencyKey),
        ...opt('outbox', opts.outbox),
      });
      return writeResult(table, raw);
    },
    async count(opts: DbCountOptions<unknown> = {}) {
      const filter = combineFilters(encodeWhere(table, opts.where), opts.filter);
      const raw = await handle.execute({
        op: 'count',
        table: tableId,
        ...opt('filter', filter),
      });
      const r = resultOf(raw, 'count');
      if (typeof r['count'] !== 'number') {
        throw new PlatformError('INTERNAL', 'Unexpected count from the data gateway');
      }
      return r['count'];
    },
  };
  return client as Client;
}

/**
 * Build a `{ tableName: client }` object. `T` is supplied by generated code (the typed `…Db`
 * interface); the metadata is the generated, immutable table map.
 */
export function createDbClient<T>(
  handle: FunctionDbHandle,
  tables: Readonly<Record<string, DbTableMeta>>,
): T {
  const out: Record<string, unknown> = {};
  for (const [name, meta] of Object.entries(tables)) {
    out[name] = createTableClient(handle, meta);
  }
  return Object.freeze(out) as T;
}
