/**
 * Pure query AST → parameterized SQLite SQL compiler.
 *
 * Identifiers come only from {@link PhysicalSchema} and are quoted via {@link quoteIdentifier}.
 * Values are never string-interpolated into SQL — only `?` placeholders + bind params.
 *
 * Decimal inequality / ORDER BY compare via the scaled-integer encoding of
 * {@link decimalSortKey} (precision ≤ 18 fits SQLite INTEGER). Decimal SUM/AVG are
 * marked for exact executor-side folding over canonical TEXT (see shape.decimalFold).
 */

import { PlatformError } from '@meitheal/contracts';
import type { PredicateContext, PredicateValue, RowPredicate } from '@meitheal/policy';
import {
  SQLITE_SEMANTICS,
  assertQuerySupported,
  decodeCursor,
  normalizeQuery,
  type Filter,
  type NormalizedFindMany,
  type NormalizedOrderByItem,
  type Query,
  type WireLiteral,
  type FieldWireType,
  type SchemaView,
  MAX_IN_LIST_SIZE,
} from '@meitheal/query';
import {
  REVISION_COLUMN,
  type PhysicalField,
  type PhysicalSchema,
  type PhysicalTable,
} from './physical.js';
import { quoteIdentifier } from './sql-guard.js';
import {
  decimalSortKey,
  encodeDecimal,
  encodeValue,
  type SqliteBindValue,
  type ValueType,
} from './value-codecs.js';

const LIKE_ESCAPE = '\\';

export type CompileQueryOptions = {
  /** Row predicate AND-ed into every read/update/delete WHERE. */
  rowFilter?: RowPredicate | undefined;
  /** Values for predicate context refs (actor.userId, …). */
  predicateContext?: PredicateContext | undefined;
  /**
   * Field allow-list. Requesting a denied field for select/filter/order/write
   * fails with PERMISSION_DENIED (never silently dropped).
   */
  allowedFields?: 'all' | readonly string[] | undefined;
};

export type DecimalFoldPlan =
  | {
      kind: 'fold';
      alias: string;
      fn: 'sum' | 'avg';
      fieldId: string;
      precision: number;
      scale: number;
    }
  | {
      /** SQL returned a scaled integer from MIN/MAX(sqlDecimalScaled(...)). */
      kind: 'scaledMinMax';
      alias: string;
      fieldId: string;
      precision: number;
      scale: number;
    };

export type CompiledShape =
  | {
      kind: 'findById';
      tableId: string;
      fields: readonly string[];
      includeRevision: true;
    }
  | {
      kind: 'findMany';
      tableId: string;
      fields: readonly string[];
      includeRevision: true;
      orderBy: readonly NormalizedOrderByItem[];
      filter: Filter | undefined;
      limit: number;
    }
  | { kind: 'count' }
  | {
      kind: 'aggregate';
      aliases: readonly string[];
      /** Decimal sum/avg computed exactly in the executor (not via SQL SUM/AVG). */
      decimalFold: readonly DecimalFoldPlan[];
    }
  | {
      kind: 'create';
      tableId: string;
      fields: readonly string[];
      includeRevision: true;
    }
  | {
      kind: 'update';
      tableId: string;
      fields: readonly string[];
      includeRevision: true;
      expectedRevision: string | undefined;
    }
  | {
      kind: 'delete';
      tableId: string;
      expectedRevision: string | undefined;
    }
  | {
      kind: 'batch';
      items: readonly CompiledQuery[];
    };

export type CompiledQuery = {
  sql: string;
  params: readonly SqliteBindValue[];
  shape: CompiledShape;
};

function failValidation(message: string, details?: Record<string, unknown>): never {
  throw new PlatformError('VALIDATION_FAILED', message, details ? { details } : {});
}

function failPermission(message: string, details?: Record<string, unknown>): never {
  throw new PlatformError('PERMISSION_DENIED', message, details ? { details } : {});
}

function failCapability(feature: string, reason: string): never {
  throw new PlatformError(
    'CAPABILITY_UNAVAILABLE',
    `Query feature "${feature}" is unavailable: ${reason}`,
    { details: { capability: feature } },
  );
}

function valueTypeToWire(type: ValueType): FieldWireType {
  switch (type.type) {
    case 'uuid':
      return 'uuid';
    case 'text':
    case 'enum':
    case 'date':
      return 'text';
    case 'integer':
      return 'integer';
    case 'bigint':
      return 'bigint';
    case 'decimal':
      return 'decimal';
    case 'json':
      return 'json';
    case 'timestamp':
      return 'timestamp';
    case 'boolean':
      return 'boolean';
    default: {
      const _e: never = type;
      return _e;
    }
  }
}

/** Build a SchemaView from physical mapping for normalizeQuery / assertQuerySupported. */
export function physicalToSchemaView(physical: PhysicalSchema): SchemaView {
  const tables: Record<
    string,
    {
      fields: Record<
        string,
        {
          wireType: FieldWireType;
          nullable: boolean;
          primaryKey: boolean;
          filterable: boolean;
          sortable: boolean;
        }
      >;
    }
  > = {};
  for (const [tableId, table] of Object.entries(physical.tables)) {
    const fields: Record<
      string,
      {
        wireType: FieldWireType;
        nullable: boolean;
        primaryKey: boolean;
        filterable: boolean;
        sortable: boolean;
      }
    > = {};
    const pkSet = new Set(table.primaryKey);
    for (const fieldId of table.fieldOrder) {
      const f = table.fields[fieldId];
      if (!f) continue;
      const wireType = valueTypeToWire(f.type);
      fields[fieldId] = {
        wireType,
        nullable: f.nullable,
        primaryKey: pkSet.has(fieldId),
        filterable: wireType !== 'json',
        sortable: wireType !== 'json' && wireType !== 'boolean',
      };
    }
    tables[tableId] = { fields };
  }
  return { tables } as SchemaView;
}

function requireTable(physical: PhysicalSchema, tableId: string): PhysicalTable {
  const table = physical.tables[tableId];
  if (!table) failValidation(`unknown table "${tableId}"`, { tableId });
  return table;
}

function requireField(table: PhysicalTable, fieldId: string): PhysicalField {
  const field = table.fields[fieldId];
  if (!field) failValidation(`unknown field "${fieldId}" on table "${table.tableId}"`, { fieldId });
  return field;
}

function assertFieldAllowed(
  fieldId: string,
  allowed: 'all' | readonly string[] | undefined,
  role: string,
): void {
  if (allowed === undefined || allowed === 'all') return;
  if (!allowed.includes(fieldId)) {
    failPermission(`field "${fieldId}" is not allowed for ${role}`, { fieldId, role });
  }
}

function qCol(field: PhysicalField): string {
  return quoteIdentifier(field.column);
}

function qTable(table: PhysicalTable): string {
  return quoteIdentifier(table.table);
}

function qRev(): string {
  return quoteIdentifier(REVISION_COLUMN);
}

function wirePayload(lit: WireLiteral): unknown {
  if (lit.type === 'null') return null;
  return lit.value;
}

function bindLiteral(field: PhysicalField, lit: WireLiteral): SqliteBindValue {
  if (lit.type === 'null') {
    return encodeValue({ ...field.type, nullable: true } as ValueType, null);
  }
  if (field.type.type === 'json' && lit.type === 'json') {
    return encodeValue(field.type, lit.value);
  }
  // Enum / date physical types accept text wire literals.
  if (field.type.type === 'enum' && lit.type === 'text') {
    return encodeValue(field.type, lit.value);
  }
  if (field.type.type === 'date' && lit.type === 'text') {
    return encodeValue(field.type, lit.value);
  }
  return encodeValue(field.type, wirePayload(lit));
}

/**
 * SQL expression yielding the signed scaled integer for a decimal TEXT column.
 * Used for inequality / ORDER BY (precision must be ≤ 18 so the value fits int64).
 */
function sqlDecimalScaled(qcol: string, scale: number): string {
  const abs = `(CASE WHEN ${qcol} LIKE '-%' THEN SUBSTR(${qcol}, 2) ELSE ${qcol} END)`;
  const intPart = `(CASE WHEN INSTR(${abs}, '.') = 0 THEN ${abs} ELSE SUBSTR(${abs}, 1, INSTR(${abs}, '.') - 1) END)`;
  const fracRaw = `(CASE WHEN INSTR(${abs}, '.') = 0 THEN '' ELSE SUBSTR(${abs}, INSTR(${abs}, '.') + 1) END)`;
  const fracPadded = `SUBSTR(${fracRaw} || '${'0'.repeat(scale)}', 1, ${scale})`;
  const pow = 10 ** scale;
  const mag = `(CAST(${intPart} AS INTEGER) * ${pow} + CAST(${fracPadded} AS INTEGER))`;
  return `(CASE WHEN ${qcol} IS NULL THEN NULL WHEN ${qcol} LIKE '-%' AND ${mag} != 0 THEN -${mag} ELSE ${mag} END)`;
}

function assertDecimalOrderable(field: PhysicalField): asserts field is PhysicalField & {
  type: Extract<ValueType, { type: 'decimal' }>;
} {
  if (field.type.type !== 'decimal') return;
  if (field.type.precision > 18) {
    failCapability(
      'decimalExactArithmetic',
      `decimal inequality/order requires precision ≤ 18 for SQLite scaled-integer compare (got ${field.type.precision})`,
    );
  }
}

function compareExpr(
  field: PhysicalField,
  op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte',
  params: SqliteBindValue[],
  lit: WireLiteral,
): string {
  const col = qCol(field);
  if (field.type.type === 'json') {
    failCapability('jsonComparison', 'comparison on json fields');
  }
  if (lit.type === 'null') {
    failValidation(`${op} with null literal is invalid; use isNull/isNotNull`);
  }

  if (field.type.type === 'decimal' && op !== 'eq' && op !== 'ne') {
    assertDecimalOrderable(field);
    const canonical = encodeDecimal(
      lit.type === 'decimal' ? lit.value : String(wirePayload(lit)),
      field.type.precision,
      field.type.scale,
    );
    const key = decimalSortKey(canonical, field.type.precision, field.type.scale);
    // Bind scaled integer (same as sqlDecimalScaled) for exact compare.
    const digits = key.slice(1);
    let scaled: bigint;
    if (key.startsWith('0')) {
      const max = 10n ** BigInt(field.type.precision) - 1n;
      scaled = -(max - BigInt(digits));
    } else {
      scaled = BigInt(digits);
    }
    params.push(scaled);
    const left = sqlDecimalScaled(col, field.type.scale);
    const sqlOp = op === 'lt' ? '<' : op === 'lte' ? '<=' : op === 'gt' ? '>' : '>=';
    return `${left} ${sqlOp} ?`;
  }

  params.push(bindLiteral(field, lit));
  const sqlOp =
    op === 'eq'
      ? '='
      : op === 'ne'
        ? '!='
        : op === 'lt'
          ? '<'
          : op === 'lte'
            ? '<='
            : op === 'gt'
              ? '>'
              : '>=';
  return `${col} ${sqlOp} ?`;
}

function escapeLikePattern(raw: string): string {
  return raw
    .replaceAll(LIKE_ESCAPE, LIKE_ESCAPE + LIKE_ESCAPE)
    .replaceAll('%', LIKE_ESCAPE + '%')
    .replaceAll('_', LIKE_ESCAPE + '_');
}

function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function compileFilter(
  filter: Filter,
  table: PhysicalTable,
  params: SqliteBindValue[],
  allowed: 'all' | readonly string[] | undefined,
): string {
  switch (filter.op) {
    case 'and': {
      const parts = filter.args.map((a) => `(${compileFilter(a, table, params, allowed)})`);
      return parts.join(' AND ');
    }
    case 'or': {
      const parts = filter.args.map((a) => `(${compileFilter(a, table, params, allowed)})`);
      return parts.join(' OR ');
    }
    case 'not':
      return `NOT (${compileFilter(filter.arg, table, params, allowed)})`;
    case 'isNull': {
      assertFieldAllowed(filter.field, allowed, 'filter');
      const field = requireField(table, filter.field);
      return `${qCol(field)} IS NULL`;
    }
    case 'isNotNull': {
      assertFieldAllowed(filter.field, allowed, 'filter');
      const field = requireField(table, filter.field);
      return `${qCol(field)} IS NOT NULL`;
    }
    case 'eq':
    case 'ne':
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      assertFieldAllowed(filter.field, allowed, 'filter');
      const field = requireField(table, filter.field);
      return compareExpr(field, filter.op, params, filter.value);
    }
    case 'in': {
      assertFieldAllowed(filter.field, allowed, 'filter');
      const field = requireField(table, filter.field);
      if (field.type.type === 'json') {
        failCapability('jsonComparison', 'comparison on json fields');
      }
      if (filter.values.length > MAX_IN_LIST_SIZE) {
        failValidation(`in-list exceeds max ${MAX_IN_LIST_SIZE}`);
      }
      const placeholders: string[] = [];
      for (const v of filter.values) {
        placeholders.push('?');
        params.push(bindLiteral(field, v));
      }
      return `${qCol(field)} IN (${placeholders.join(', ')})`;
    }
    case 'startsWith':
    case 'contains': {
      assertFieldAllowed(filter.field, allowed, 'filter');
      const field = requireField(table, filter.field);
      if (field.type.type !== 'text') {
        failValidation(`${filter.op} requires a text field`);
      }
      const sensitive = filter.caseSensitive !== false;
      let needle = escapeLikePattern(filter.value.value);
      if (filter.op === 'startsWith') needle = `${needle}%`;
      else needle = `%${needle}%`;
      if (!sensitive) needle = asciiLower(needle);
      params.push(needle);
      params.push(LIKE_ESCAPE);
      if (sensitive) {
        return `${qCol(field)} LIKE ? ESCAPE ?`;
      }
      // SQLite lower() is ASCII-only unless ICU is linked — matches SQLITE_SEMANTICS.
      return `LOWER(${qCol(field)}) LIKE ? ESCAPE ?`;
    }
    default: {
      const _e: never = filter;
      return _e;
    }
  }
}

function resolvePredicateValue(value: PredicateValue, ctx: PredicateContext): SqliteBindValue {
  if (value !== null && typeof value === 'object' && 'ref' in value) {
    let resolved: string | undefined;
    if (value.ref === 'actor.userId') resolved = ctx.userId;
    else if (value.ref === 'actor.installationId') resolved = ctx.installationId;
    else if (value.ref === 'actor.serviceId') resolved = ctx.serviceId;
    if (resolved === undefined) {
      // Fail closed: unresolvable context makes the predicate match nothing.
      return `__platform_unresolved_${value.ref}__`;
    }
    return resolved;
  }
  if (value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

function compileRowPredicate(
  pred: RowPredicate,
  table: PhysicalTable,
  params: SqliteBindValue[],
  ctx: PredicateContext,
  allowed: 'all' | readonly string[] | undefined,
): string {
  switch (pred.op) {
    case 'and':
      return pred.args
        .map((a) => `(${compileRowPredicate(a, table, params, ctx, allowed)})`)
        .join(' AND ');
    case 'or':
      return pred.args
        .map((a) => `(${compileRowPredicate(a, table, params, ctx, allowed)})`)
        .join(' OR ');
    case 'not':
      return `NOT (${compileRowPredicate(pred.arg, table, params, ctx, allowed)})`;
    case 'isNull': {
      assertFieldAllowed(pred.field, allowed, 'rowFilter');
      const field = requireField(table, pred.field);
      return `${qCol(field)} IS NULL`;
    }
    case 'eq':
    case 'ne': {
      assertFieldAllowed(pred.field, allowed, 'rowFilter');
      const field = requireField(table, pred.field);
      params.push(resolvePredicateValue(pred.value, ctx));
      return `${qCol(field)} ${pred.op === 'eq' ? '=' : '!='} ?`;
    }
    case 'in': {
      assertFieldAllowed(pred.field, allowed, 'rowFilter');
      const field = requireField(table, pred.field);
      const parts: string[] = [];
      for (const v of pred.values) {
        parts.push('?');
        params.push(resolvePredicateValue(v, ctx));
      }
      return `${qCol(field)} IN (${parts.join(', ')})`;
    }
    default: {
      const _e: never = pred;
      return _e;
    }
  }
}

function combineWhere(parts: string[]): string {
  if (parts.length === 0) return '';
  return ` WHERE ${parts.map((p) => `(${p})`).join(' AND ')}`;
}

function orderExpr(field: PhysicalField, item: NormalizedOrderByItem): string {
  const col = qCol(field);
  if (field.type.type === 'json') {
    failCapability('jsonOrdering', 'ordering on json fields');
  }
  let expr = col;
  if (field.type.type === 'decimal') {
    assertDecimalOrderable(field);
    expr = sqlDecimalScaled(col, field.type.scale);
  }
  const dir = item.direction === 'asc' ? 'ASC' : 'DESC';
  const nulls = item.nulls === 'first' ? 'NULLS FIRST' : 'NULLS LAST';
  return `${expr} ${dir} ${nulls}`;
}

function compileOrderBy(
  orderBy: readonly NormalizedOrderByItem[],
  table: PhysicalTable,
  allowed: 'all' | readonly string[] | undefined,
): string {
  const parts: string[] = [];
  for (const item of orderBy) {
    assertFieldAllowed(item.field, allowed, 'orderBy');
    const field = requireField(table, item.field);
    parts.push(orderExpr(field, item));
  }
  return parts.length === 0 ? '' : ` ORDER BY ${parts.join(', ')}`;
}

/**
 * Keyset "strictly after cursor" predicate for multi-column orderings with NULLs.
 * Emits a disjunction of prefix-equalities + next-column inequalities.
 */
function compileKeysetAfter(
  orderBy: readonly NormalizedOrderByItem[],
  keys: readonly { field: string; value: WireLiteral | { type: 'null' } }[],
  table: PhysicalTable,
  params: SqliteBindValue[],
  allowed: 'all' | readonly string[] | undefined,
): string {
  if (keys.length !== orderBy.length) {
    failValidation('cursor key count does not match ordering', {
      keys: keys.length,
      orderBy: orderBy.length,
    });
  }

  const orParts: string[] = [];

  for (let i = 0; i < orderBy.length; i++) {
    const andParts: string[] = [];
    for (let j = 0; j < i; j++) {
      const o = orderBy[j]!;
      const k = keys[j]!;
      if (k.field !== o.field) {
        failValidation('cursor key field does not match ordering');
      }
      assertFieldAllowed(o.field, allowed, 'orderBy');
      const field = requireField(table, o.field);
      const col = qCol(field);
      if (k.value.type === 'null') {
        andParts.push(`${col} IS NULL`);
      } else if (field.type.type === 'decimal') {
        assertDecimalOrderable(field);
        const lit = k.value;
        const bound = bindLiteral(field, lit);
        // Equality on canonical storage (not scaled) for prefix match.
        params.push(bound);
        andParts.push(`${col} = ?`);
      } else {
        params.push(bindLiteral(field, k.value));
        andParts.push(`${col} = ?`);
      }
    }

    const o = orderBy[i]!;
    const k = keys[i]!;
    if (k.field !== o.field) failValidation('cursor key field does not match ordering');
    assertFieldAllowed(o.field, allowed, 'orderBy');
    const field = requireField(table, o.field);
    const col = qCol(field);
    const isNull = k.value.type === 'null';
    const asc = o.direction === 'asc';
    const nullsFirst = o.nulls === 'first';

    let step: string;
    if (isNull) {
      if (asc && nullsFirst) {
        // After NULL in ASC NULLS FIRST → any non-NULL.
        step = `${col} IS NOT NULL`;
      } else if (asc && !nullsFirst) {
        // After NULL in ASC NULLS LAST → nothing at this column (only deeper keys).
        step = '0'; // false; deeper keys handle ties among NULLs
      } else if (!asc && !nullsFirst) {
        // After NULL in DESC NULLS LAST → nothing at this column.
        step = '0';
      } else {
        // DESC NULLS FIRST, after NULL → any non-NULL.
        step = `${col} IS NOT NULL`;
      }
    } else {
      const lit = k.value as WireLiteral;
      if (field.type.type === 'decimal') {
        assertDecimalOrderable(field);
        const cmp = compareExpr(field, asc ? 'gt' : 'lt', params, lit);
        if (asc && !nullsFirst) {
          step = `(${cmp} OR ${col} IS NULL)`;
        } else if (!asc && nullsFirst) {
          step = `(${cmp} OR ${col} IS NULL)`;
        } else if (!asc && !nullsFirst) {
          // DESC NULLS LAST: after value → smaller values OR NULL
          step = `(${cmp} OR ${col} IS NULL)`;
        } else {
          // ASC NULLS FIRST: after value → greater values only (NULLs already passed)
          step = cmp;
        }
      } else {
        params.push(bindLiteral(field, lit));
        if (asc && nullsFirst) {
          step = `${col} > ?`;
        } else if (asc && !nullsFirst) {
          step = `(${col} > ? OR ${col} IS NULL)`;
        } else if (!asc && nullsFirst) {
          step = `(${col} < ? OR ${col} IS NULL)`;
        } else {
          // DESC NULLS LAST
          step = `(${col} < ? OR ${col} IS NULL)`;
        }
      }
    }

    andParts.push(step);
    orParts.push(`(${andParts.join(' AND ')})`);
  }

  return `(${orParts.join(' OR ')})`;
}

function selectList(
  table: PhysicalTable,
  select: readonly string[] | undefined,
  allowed: 'all' | readonly string[] | undefined,
): { sql: string; fields: string[] } {
  const fields = select !== undefined && select.length > 0 ? [...select] : [...table.fieldOrder];
  for (const f of fields) {
    assertFieldAllowed(f, allowed, 'select');
    requireField(table, f);
  }
  const cols = [...fields.map((f) => qCol(requireField(table, f))), qRev()];
  return { sql: cols.join(', '), fields };
}

function singlePk(table: PhysicalTable): PhysicalField {
  if (table.primaryKey.length !== 1) {
    failCapability(
      'compositePrimaryKey',
      'findById/update/delete require a single-column primary key',
    );
  }
  return requireField(table, table.primaryKey[0]!);
}

function compileFindById(
  query: Extract<Query, { op: 'findById' }>,
  physical: PhysicalSchema,
  options: CompileQueryOptions,
): CompiledQuery {
  // Includes are orchestrated by the gateway / include-loader (batched IN), not JOINed here.
  if (query.include !== undefined && query.include.length > 0) {
    failCapability(
      'include',
      'strip includes before compileQuery; use attachIncludes / the data gateway',
    );
  }
  const table = requireTable(physical, query.table);
  const pk = singlePk(table);
  const params: SqliteBindValue[] = [];
  const { sql: cols, fields } = selectList(table, query.select, options.allowedFields);
  const whereParts: string[] = [];
  params.push(bindLiteral(pk, query.id));
  whereParts.push(`${qCol(pk)} = ?`);
  if (options.rowFilter) {
    whereParts.push(
      compileRowPredicate(
        options.rowFilter,
        table,
        params,
        options.predicateContext ?? {},
        options.allowedFields,
      ),
    );
  }
  const sql = `SELECT ${cols} FROM ${qTable(table)}${combineWhere(whereParts)} LIMIT 1`;
  return {
    sql,
    params,
    shape: { kind: 'findById', tableId: table.tableId, fields, includeRevision: true },
  };
}

async function compileFindMany(
  query: NormalizedFindMany,
  physical: PhysicalSchema,
  options: CompileQueryOptions,
): Promise<CompiledQuery> {
  // Includes are orchestrated by the gateway / include-loader (batched IN), not JOINed here.
  if (query.include !== undefined && query.include.length > 0) {
    failCapability(
      'include',
      'strip includes before compileQuery; use attachIncludes / the data gateway',
    );
  }
  const table = requireTable(physical, query.table);
  const params: SqliteBindValue[] = [];
  const { sql: cols, fields } = selectList(table, query.select, options.allowedFields);
  const whereParts: string[] = [];
  if (query.filter) {
    whereParts.push(compileFilter(query.filter, table, params, options.allowedFields));
  }
  if (options.rowFilter) {
    whereParts.push(
      compileRowPredicate(
        options.rowFilter,
        table,
        params,
        options.predicateContext ?? {},
        options.allowedFields,
      ),
    );
  }
  if (query.cursor !== undefined) {
    let body;
    try {
      body = await decodeCursor(query.cursor, {
        table: query.table,
        filter: query.filter,
        orderBy: query.orderBy,
      });
    } catch (error) {
      if (error instanceof PlatformError) {
        throw new PlatformError('VALIDATION_FAILED', error.message, {
          cause: error,
          details: error.details,
        });
      }
      throw error;
    }
    whereParts.push(
      compileKeysetAfter(query.orderBy, body.keys, table, params, options.allowedFields),
    );
  }
  const orderSql = compileOrderBy(query.orderBy, table, options.allowedFields);
  // Fetch limit+1 so the executor can detect a next page without a separate count.
  params.push(query.limit + 1);
  const sql = `SELECT ${cols} FROM ${qTable(table)}${combineWhere(whereParts)}${orderSql} LIMIT ?`;
  return {
    sql,
    params,
    shape: {
      kind: 'findMany',
      tableId: table.tableId,
      fields,
      includeRevision: true,
      orderBy: query.orderBy,
      filter: query.filter,
      limit: query.limit,
    },
  };
}

function compileCount(
  query: Extract<Query, { op: 'count' }>,
  physical: PhysicalSchema,
  options: CompileQueryOptions,
): CompiledQuery {
  const table = requireTable(physical, query.table);
  const params: SqliteBindValue[] = [];
  const whereParts: string[] = [];
  if (query.filter) {
    whereParts.push(compileFilter(query.filter, table, params, options.allowedFields));
  }
  if (options.rowFilter) {
    whereParts.push(
      compileRowPredicate(
        options.rowFilter,
        table,
        params,
        options.predicateContext ?? {},
        options.allowedFields,
      ),
    );
  }
  const sql = `SELECT COUNT(*) AS ${quoteIdentifier('count')} FROM ${qTable(table)}${combineWhere(whereParts)}`;
  return { sql, params, shape: { kind: 'count' } };
}

function scaledToCanonical(scaled: bigint, precision: number, scale: number): string {
  const neg = scaled < 0n;
  const abs = neg ? -scaled : scaled;
  const digits = abs.toString().padStart(scale + 1, '0');
  const intPart = digits.slice(0, digits.length - scale) || '0';
  const frac = scale === 0 ? '' : digits.slice(-scale);
  const raw = scale === 0 ? intPart : `${intPart}.${frac}`;
  return encodeDecimal(neg && abs !== 0n ? `-${raw}` : raw, precision, scale);
}

export { scaledToCanonical };

function compileAggregate(
  query: Extract<Query, { op: 'aggregate' }>,
  physical: PhysicalSchema,
  options: CompileQueryOptions,
): CompiledQuery {
  const table = requireTable(physical, query.table);
  const params: SqliteBindValue[] = [];
  const whereParts: string[] = [];
  if (query.filter) {
    whereParts.push(compileFilter(query.filter, table, params, options.allowedFields));
  }
  if (options.rowFilter) {
    whereParts.push(
      compileRowPredicate(
        options.rowFilter,
        table,
        params,
        options.predicateContext ?? {},
        options.allowedFields,
      ),
    );
  }

  const selectParts: string[] = [];
  const aliases: string[] = [];
  const decimalFold: DecimalFoldPlan[] = [];

  for (const agg of query.aggregates) {
    aliases.push(agg.alias);
    const aliasSql = quoteIdentifier(agg.alias);
    switch (agg.fn) {
      case 'count': {
        if (agg.field === undefined) {
          selectParts.push(`COUNT(*) AS ${aliasSql}`);
        } else {
          assertFieldAllowed(agg.field, options.allowedFields, 'aggregate');
          const field = requireField(table, agg.field);
          selectParts.push(`COUNT(${qCol(field)}) AS ${aliasSql}`);
        }
        break;
      }
      case 'sum': {
        assertFieldAllowed(agg.field, options.allowedFields, 'aggregate');
        const field = requireField(table, agg.field);
        if (field.type.type === 'decimal') {
          decimalFold.push({
            kind: 'fold',
            alias: agg.alias,
            fn: 'sum',
            fieldId: agg.field,
            precision: field.type.precision,
            scale: field.type.scale,
          });
          selectParts.push(`CAST(NULL AS TEXT) AS ${aliasSql}`);
        } else if (field.type.type === 'integer' || field.type.type === 'bigint') {
          selectParts.push(`SUM(${qCol(field)}) AS ${aliasSql}`);
        } else {
          failCapability('floatAggregates', `sum is not supported for type ${field.type.type}`);
        }
        break;
      }
      case 'min':
      case 'max': {
        assertFieldAllowed(agg.field, options.allowedFields, 'aggregate');
        const field = requireField(table, agg.field);
        if (field.type.type === 'json' || field.type.type === 'boolean') {
          failValidation(`${agg.fn} is not supported for type ${field.type.type}`);
        }
        if (field.type.type === 'decimal') {
          assertDecimalOrderable(field);
          const scaled = sqlDecimalScaled(qCol(field), field.type.scale);
          selectParts.push(`${agg.fn.toUpperCase()}(${scaled}) AS ${aliasSql}`);
          decimalFold.push({
            kind: 'scaledMinMax',
            alias: agg.alias,
            fieldId: agg.field,
            precision: field.type.precision,
            scale: field.type.scale,
          });
        } else {
          selectParts.push(`${agg.fn.toUpperCase()}(${qCol(field)}) AS ${aliasSql}`);
        }
        break;
      }
      case 'avg': {
        assertFieldAllowed(agg.field, options.allowedFields, 'aggregate');
        const field = requireField(table, agg.field);
        if (field.type.type !== 'decimal') {
          failCapability('avgInteger', `avg of ${field.type.type} is unsupported; use decimal`);
        }
        decimalFold.push({
          kind: 'fold',
          alias: agg.alias,
          fn: 'avg',
          fieldId: agg.field,
          precision: field.type.precision,
          scale: field.type.scale,
        });
        selectParts.push(`CAST(NULL AS TEXT) AS ${aliasSql}`);
        break;
      }
      default: {
        const _e: never = agg;
        return _e;
      }
    }
  }

  const sql = `SELECT ${selectParts.join(', ')} FROM ${qTable(table)}${combineWhere(whereParts)}`;
  return {
    sql,
    params,
    shape: {
      kind: 'aggregate',
      aliases,
      decimalFold,
    },
  };
}

function compileCreate(
  query: Extract<Query, { op: 'create' }>,
  physical: PhysicalSchema,
  options: CompileQueryOptions,
): CompiledQuery {
  const table = requireTable(physical, query.table);
  const fields = Object.keys(query.data);
  if (fields.length === 0) failValidation('create data must contain at least one field');
  const params: SqliteBindValue[] = [];
  const cols: string[] = [];
  for (const fieldId of fields) {
    assertFieldAllowed(fieldId, options.allowedFields, 'write');
    const field = requireField(table, fieldId);
    cols.push(qCol(field));
    const lit = query.data[fieldId];
    if (lit === undefined) failValidation(`missing data for field "${fieldId}"`);
    params.push(bindLiteral(field, lit));
  }
  cols.push(qRev());
  params.push(1);
  const placeholders = cols.map(() => '?').join(', ');
  // Return the inserted row (including revision) via a follow-up SELECT in the executor.
  // INSERT itself:
  const sql = `INSERT INTO ${qTable(table)} (${cols.join(', ')}) VALUES (${placeholders})`;
  return {
    sql,
    params,
    shape: {
      kind: 'create',
      tableId: table.tableId,
      fields,
      includeRevision: true,
    },
  };
}

function compileUpdate(
  query: Extract<Query, { op: 'update' }>,
  physical: PhysicalSchema,
  options: CompileQueryOptions,
): CompiledQuery {
  const table = requireTable(physical, query.table);
  const pk = singlePk(table);
  const fields = Object.keys(query.data);
  if (fields.length === 0) failValidation('update data must contain at least one field');
  // PK fields cannot be updated via data map.
  for (const f of fields) {
    if (table.primaryKey.includes(f)) {
      failValidation('primary key fields cannot be updated');
    }
  }
  const params: SqliteBindValue[] = [];
  const sets: string[] = [];
  for (const fieldId of fields) {
    assertFieldAllowed(fieldId, options.allowedFields, 'write');
    const field = requireField(table, fieldId);
    const lit = query.data[fieldId];
    if (lit === undefined) failValidation(`missing data for field "${fieldId}"`);
    sets.push(`${qCol(field)} = ?`);
    params.push(bindLiteral(field, lit));
  }
  sets.push(`${qRev()} = ${qRev()} + 1`);

  const whereParts: string[] = [];
  params.push(bindLiteral(pk, query.id));
  whereParts.push(`${qCol(pk)} = ?`);
  if (query.expectedRevision !== undefined) {
    params.push(Number(query.expectedRevision));
    whereParts.push(`${qRev()} = ?`);
  }
  if (options.rowFilter) {
    whereParts.push(
      compileRowPredicate(
        options.rowFilter,
        table,
        params,
        options.predicateContext ?? {},
        options.allowedFields,
      ),
    );
  }
  const sql = `UPDATE ${qTable(table)} SET ${sets.join(', ')}${combineWhere(whereParts)}`;
  return {
    sql,
    params,
    shape: {
      kind: 'update',
      tableId: table.tableId,
      fields,
      includeRevision: true,
      expectedRevision: query.expectedRevision,
    },
  };
}

function compileDelete(
  query: Extract<Query, { op: 'delete' }>,
  physical: PhysicalSchema,
  options: CompileQueryOptions,
): CompiledQuery {
  const table = requireTable(physical, query.table);
  const pk = singlePk(table);
  const params: SqliteBindValue[] = [];
  const whereParts: string[] = [];
  params.push(bindLiteral(pk, query.id));
  whereParts.push(`${qCol(pk)} = ?`);
  if (query.expectedRevision !== undefined) {
    params.push(Number(query.expectedRevision));
    whereParts.push(`${qRev()} = ?`);
  }
  if (options.rowFilter) {
    whereParts.push(
      compileRowPredicate(
        options.rowFilter,
        table,
        params,
        options.predicateContext ?? {},
        options.allowedFields,
      ),
    );
  }
  const sql = `DELETE FROM ${qTable(table)}${combineWhere(whereParts)}`;
  return {
    sql,
    params,
    shape: {
      kind: 'delete',
      tableId: table.tableId,
      expectedRevision: query.expectedRevision,
    },
  };
}

/**
 * Compile a dialect-neutral query AST into a single parameterized SQLite statement
 * (or a batch of compiled statements). Never interpolates values into SQL text.
 */
export async function compileQuery(
  query: Query,
  physical: PhysicalSchema,
  options: CompileQueryOptions = {},
): Promise<CompiledQuery> {
  const schemaView = physicalToSchemaView(physical);
  assertQuerySupported(query, SQLITE_SEMANTICS, { schemaView });
  const normalized = normalizeQuery(query, { schemaView });

  switch (normalized.op) {
    case 'findById':
      return compileFindById(normalized, physical, options);
    case 'findMany':
      return compileFindMany(normalized, physical, options);
    case 'count':
      return compileCount(normalized, physical, options);
    case 'aggregate':
      return compileAggregate(normalized, physical, options);
    case 'create':
      return compileCreate(normalized, physical, options);
    case 'update':
      return compileUpdate(normalized, physical, options);
    case 'delete':
      return compileDelete(normalized, physical, options);
    case 'batch': {
      const items: CompiledQuery[] = [];
      for (const item of normalized.items) {
        items.push(await compileQuery(item, physical, options));
      }
      return {
        sql: '',
        params: [],
        shape: { kind: 'batch', items },
      };
    }
    case 'resolveRefs':
      failCapability(
        'resolveRefs',
        'resolveRefs is orchestrated by the data gateway, not the SQL compiler',
      );
      break;
    default: {
      const _e: never = normalized;
      return _e;
    }
  }
}

/** Test/helper: LIKE escape character used by the compiler. */
export const QUERY_LIKE_ESCAPE = LIKE_ESCAPE;

/** Test/helper: escape a LIKE needle (without adding % wildcards). */
export { escapeLikePattern };

/** Exported for executor decimal min/max conversion. */
export { sqlDecimalScaled };
