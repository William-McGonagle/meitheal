import { PlatformError } from '@meitheal/contracts';
import { querySchema, type Query } from './ast.js';
import type { AggregateExpr } from './aggregate.js';
import type { Filter } from './filter.js';
import type { FieldId, TableId } from './ids.js';
import type { Include } from './include.js';
import {
  AVG_WIRE_TYPES,
  literalMatchesFieldType,
  ORDERABLE_WIRE_TYPES,
  SUMMABLE_WIRE_TYPES,
  type WireLiteral,
} from './literals.js';
import type { OrderByItem } from './ordering.js';
import { getField, getTable, type SchemaView } from './schema-view.js';

export type QueryDiagnostic = {
  path: string;
  message: string;
  code: 'VALIDATION_FAILED' | 'INVALID_REQUEST';
};

export type ValidateQueryResult =
  { ok: true; query: Query; diagnostics: [] } | { ok: false; diagnostics: QueryDiagnostic[] };

export type ValidateQueryOptions = {
  schemaView: SchemaView;
};

function checkLiteralAgainstField(
  lit: WireLiteral,
  table: TableId,
  field: FieldId,
  path: string,
  view: SchemaView,
  diagnostics: QueryDiagnostic[],
  opts: { requireFilterable?: boolean; requireSortable?: boolean } = {},
): void {
  const fv = getField(view, table, field);
  if (!fv) {
    diagnostics.push({
      path,
      code: 'VALIDATION_FAILED',
      message: `unknown field "${field}" on table "${table}"`,
    });
    return;
  }
  if (opts.requireFilterable && !fv.filterable) {
    diagnostics.push({
      path,
      code: 'VALIDATION_FAILED',
      message: `field "${field}" is not filterable`,
    });
  }
  if (opts.requireSortable && !fv.sortable) {
    diagnostics.push({
      path,
      code: 'VALIDATION_FAILED',
      message: `field "${field}" is not sortable`,
    });
  }
  if (!literalMatchesFieldType(lit, fv.wireType, fv.nullable)) {
    diagnostics.push({
      path,
      code: 'VALIDATION_FAILED',
      message: `type mismatch: literal type "${lit.type}" is not assignable to field "${field}" of type "${fv.wireType}"${fv.nullable ? ' | null' : ''}`,
    });
  }
}

function walkFilter(
  filter: Filter,
  table: TableId,
  path: string,
  view: SchemaView,
  diagnostics: QueryDiagnostic[],
): void {
  switch (filter.op) {
    case 'and':
    case 'or':
      filter.args.forEach((a, i) => walkFilter(a, table, `${path}.args[${i}]`, view, diagnostics));
      return;
    case 'not':
      walkFilter(filter.arg, table, `${path}.arg`, view, diagnostics);
      return;
    case 'isNull':
    case 'isNotNull': {
      const fv = getField(view, table, filter.field);
      if (!fv) {
        diagnostics.push({
          path: `${path}.field`,
          code: 'VALIDATION_FAILED',
          message: `unknown field "${filter.field}" on table "${table}"`,
        });
      } else if (!fv.filterable) {
        diagnostics.push({
          path: `${path}.field`,
          code: 'VALIDATION_FAILED',
          message: `field "${filter.field}" is not filterable`,
        });
      }
      return;
    }
    case 'in': {
      const fv = getField(view, table, filter.field);
      if (!fv) {
        diagnostics.push({
          path: `${path}.field`,
          code: 'VALIDATION_FAILED',
          message: `unknown field "${filter.field}" on table "${table}"`,
        });
        return;
      }
      if (!fv.filterable) {
        diagnostics.push({
          path: `${path}.field`,
          code: 'VALIDATION_FAILED',
          message: `field "${filter.field}" is not filterable`,
        });
      }
      let expectedType: string | undefined;
      filter.values.forEach((v, i) => {
        checkLiteralAgainstField(
          v,
          table,
          filter.field,
          `${path}.values[${i}]`,
          view,
          diagnostics,
          {
            requireFilterable: true,
          },
        );
        if (v.type !== 'null') {
          if (expectedType === undefined) expectedType = v.type;
          else if (expectedType !== v.type) {
            diagnostics.push({
              path: `${path}.values[${i}]`,
              code: 'VALIDATION_FAILED',
              message: `in-list type mismatch: expected "${expectedType}", got "${v.type}"`,
            });
          }
        }
      });
      return;
    }
    case 'startsWith':
    case 'contains': {
      const fv = getField(view, table, filter.field);
      if (!fv) {
        diagnostics.push({
          path: `${path}.field`,
          code: 'VALIDATION_FAILED',
          message: `unknown field "${filter.field}" on table "${table}"`,
        });
        return;
      }
      if (!fv.filterable) {
        diagnostics.push({
          path: `${path}.field`,
          code: 'VALIDATION_FAILED',
          message: `field "${filter.field}" is not filterable`,
        });
      }
      if (fv.wireType !== 'text') {
        diagnostics.push({
          path: `${path}.field`,
          code: 'VALIDATION_FAILED',
          message: `${filter.op} requires a text field, got "${fv.wireType}"`,
        });
      }
      return;
    }
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      const fv = getField(view, table, filter.field);
      if (!fv) {
        diagnostics.push({
          path: `${path}.field`,
          code: 'VALIDATION_FAILED',
          message: `unknown field "${filter.field}" on table "${table}"`,
        });
        return;
      }
      if (!ORDERABLE_WIRE_TYPES.has(fv.wireType)) {
        diagnostics.push({
          path: `${path}.field`,
          code: 'VALIDATION_FAILED',
          message: `ordered comparison not supported for wire type "${fv.wireType}"`,
        });
      }
      checkLiteralAgainstField(
        filter.value,
        table,
        filter.field,
        `${path}.value`,
        view,
        diagnostics,
        {
          requireFilterable: true,
        },
      );
      if (filter.value.type === 'null') {
        diagnostics.push({
          path: `${path}.value`,
          code: 'VALIDATION_FAILED',
          message: `ordered comparison cannot use a null literal (use isNull / isNotNull)`,
        });
      }
      return;
    }
    case 'eq':
    case 'ne':
      if (filter.value.type === 'null') {
        diagnostics.push({
          path: `${path}.value`,
          code: 'VALIDATION_FAILED',
          message: `${filter.op} with null literal is invalid (use isNull / isNotNull; SQL 3-valued logic)`,
        });
      }
      checkLiteralAgainstField(
        filter.value,
        table,
        filter.field,
        `${path}.value`,
        view,
        diagnostics,
        {
          requireFilterable: true,
        },
      );
      return;
  }
}

function walkOrder(
  orderBy: readonly OrderByItem[] | undefined,
  table: TableId,
  path: string,
  view: SchemaView,
  diagnostics: QueryDiagnostic[],
): void {
  if (orderBy === undefined) return;
  orderBy.forEach((o, i) => {
    const fv = getField(view, table, o.field);
    const p = `${path}[${i}]`;
    if (!fv) {
      diagnostics.push({
        path: `${p}.field`,
        code: 'VALIDATION_FAILED',
        message: `unknown field "${o.field}" on table "${table}"`,
      });
      return;
    }
    if (!fv.sortable) {
      diagnostics.push({
        path: `${p}.field`,
        code: 'VALIDATION_FAILED',
        message: `field "${o.field}" is not sortable`,
      });
    }
    if (!ORDERABLE_WIRE_TYPES.has(fv.wireType)) {
      diagnostics.push({
        path: `${p}.field`,
        code: 'VALIDATION_FAILED',
        message: `ordering not supported for wire type "${fv.wireType}"`,
      });
    }
  });
}

function walkSelect(
  select: readonly FieldId[] | undefined,
  table: TableId,
  path: string,
  view: SchemaView,
  diagnostics: QueryDiagnostic[],
): void {
  if (select === undefined) return; // undefined = all authorized fields (later)
  select.forEach((f, i) => {
    if (!getField(view, table, f)) {
      diagnostics.push({
        path: `${path}[${i}]`,
        code: 'VALIDATION_FAILED',
        message: `unknown field "${f}" on table "${table}"`,
      });
    }
  });
}

function walkInclude(
  includes: readonly Include[] | undefined,
  table: TableId,
  path: string,
  view: SchemaView,
  diagnostics: QueryDiagnostic[],
  seen: ReadonlySet<string> = new Set(),
): void {
  if (includes === undefined) return;
  includes.forEach((inc, i) => {
    const p = `${path}[${i}]`;
    if (seen.has(inc.reference)) {
      diagnostics.push({
        path: `${p}.reference`,
        code: 'VALIDATION_FAILED',
        message: `include cycle involving reference "${inc.reference}"`,
      });
      return;
    }
    // Lazy import edge resolution to keep validate free of throw-on-first-error semantics.
    let targetTable: TableId | undefined;
    try {
      // Inline resolution mirroring relationships.resolveRelationship (diagnostics, not throws).
      const own = getField(view, table, inc.reference as never);
      if (own?.references) {
        const ref = own.references;
        if (ref.kind === 'platform-user') {
          diagnostics.push({
            path: `${p}.reference`,
            code: 'VALIDATION_FAILED',
            message: `meitheal-user reference "${inc.reference}" cannot be included`,
          });
          return;
        }
        targetTable = ref.tableId;
      } else {
        for (const [tid, tview] of Object.entries(view.tables)) {
          if (tid === table) continue;
          const f = tview.fields[inc.reference];
          const ref = f?.references;
          if (ref?.kind === 'same-db' && ref.tableId === table) {
            targetTable = tid as TableId;
            break;
          }
        }
      }
    } catch {
      targetTable = undefined;
    }
    if (!targetTable) {
      diagnostics.push({
        path: `${p}.reference`,
        code: 'VALIDATION_FAILED',
        message: `unknown relationship reference "${inc.reference}" on table "${table}"`,
      });
      return;
    }
    // Cross-db targets live in another schema — field checks happen when that IR is loaded.
    if (!getTable(view, targetTable)) {
      const nextSeen = new Set(seen);
      nextSeen.add(inc.reference);
      if (inc.include && inc.include.length > 0) {
        diagnostics.push({
          path: `${p}.include`,
          code: 'VALIDATION_FAILED',
          message: 'nested includes under a cross-database hop are not supported',
        });
      }
      return;
    }
    walkSelect(inc.select, targetTable, `${p}.select`, view, diagnostics);
    if (inc.filter) walkFilter(inc.filter, targetTable, `${p}.filter`, view, diagnostics);
    walkOrder(inc.orderBy, targetTable, `${p}.orderBy`, view, diagnostics);
    const nextSeen = new Set(seen);
    nextSeen.add(inc.reference);
    walkInclude(inc.include, targetTable, `${p}.include`, view, diagnostics, nextSeen);
  });
}

function walkAggregates(
  aggregates: readonly AggregateExpr[],
  table: TableId,
  path: string,
  view: SchemaView,
  diagnostics: QueryDiagnostic[],
): void {
  aggregates.forEach((agg, i) => {
    const p = `${path}[${i}]`;
    if (agg.fn === 'count') {
      if (agg.field !== undefined) {
        const fv = getField(view, table, agg.field);
        if (!fv) {
          diagnostics.push({
            path: `${p}.field`,
            code: 'VALIDATION_FAILED',
            message: `unknown field "${agg.field}" on table "${table}"`,
          });
        }
      }
      return;
    }
    const fv = getField(view, table, agg.field);
    if (!fv) {
      diagnostics.push({
        path: `${p}.field`,
        code: 'VALIDATION_FAILED',
        message: `unknown field "${agg.field}" on table "${table}"`,
      });
      return;
    }
    switch (agg.fn) {
      case 'sum':
        if (!SUMMABLE_WIRE_TYPES.has(fv.wireType)) {
          diagnostics.push({
            path: `${p}.field`,
            code: 'VALIDATION_FAILED',
            message: `sum not supported for wire type "${fv.wireType}"`,
          });
        }
        break;
      case 'avg':
        if (!AVG_WIRE_TYPES.has(fv.wireType)) {
          diagnostics.push({
            path: `${p}.field`,
            code: 'VALIDATION_FAILED',
            message: `avg is only supported for decimal fields (got "${fv.wireType}")`,
          });
        }
        break;
      case 'min':
      case 'max':
        if (!ORDERABLE_WIRE_TYPES.has(fv.wireType)) {
          diagnostics.push({
            path: `${p}.field`,
            code: 'VALIDATION_FAILED',
            message: `${agg.fn} not supported for wire type "${fv.wireType}"`,
          });
        }
        break;
    }
  });
}

function walkData(
  data: Record<string, WireLiteral>,
  table: TableId,
  path: string,
  view: SchemaView,
  diagnostics: QueryDiagnostic[],
): void {
  for (const [field, lit] of Object.entries(data)) {
    checkLiteralAgainstField(lit, table, field as FieldId, `${path}.${field}`, view, diagnostics);
  }
}

function requireTable(
  table: TableId,
  path: string,
  view: SchemaView,
  diagnostics: QueryDiagnostic[],
): boolean {
  if (!getTable(view, table)) {
    diagnostics.push({
      path,
      code: 'VALIDATION_FAILED',
      message: `unknown table "${table}"`,
    });
    return false;
  }
  return true;
}

/**
 * Validate a query AST structurally (Zod) and against a schema view.
 * Reports ALL diagnostics (does not stop at the first error).
 */
export function validateQuery(ast: unknown, options: ValidateQueryOptions): ValidateQueryResult {
  const diagnostics: QueryDiagnostic[] = [];
  const parsed = querySchema.safeParse(ast);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      diagnostics.push({
        path: issue.path.length > 0 ? issue.path.join('.') : '(root)',
        code: 'VALIDATION_FAILED',
        message: issue.message,
      });
    }
    return { ok: false, diagnostics };
  }

  const query = parsed.data;
  const view = options.schemaView;

  const checkTableQuery = (table: TableId, base: string): boolean =>
    requireTable(table, `${base}.table`, view, diagnostics);

  switch (query.op) {
    case 'findById':
      if (checkTableQuery(query.table, 'findById')) {
        checkLiteralAgainstField(
          query.id,
          query.table,
          findPrimaryKey(view, query.table),
          'findById.id',
          view,
          diagnostics,
        );
        walkSelect(query.select, query.table, 'findById.select', view, diagnostics);
        walkInclude(query.include, query.table, 'findById.include', view, diagnostics);
      }
      break;
    case 'findMany':
      if (checkTableQuery(query.table, 'findMany')) {
        if (query.filter)
          walkFilter(query.filter, query.table, 'findMany.filter', view, diagnostics);
        walkOrder(query.orderBy, query.table, 'findMany.orderBy', view, diagnostics);
        walkSelect(query.select, query.table, 'findMany.select', view, diagnostics);
        walkInclude(query.include, query.table, 'findMany.include', view, diagnostics);
      }
      break;
    case 'create':
      if (checkTableQuery(query.table, 'create')) {
        walkData(query.data, query.table, 'create.data', view, diagnostics);
      }
      break;
    case 'update':
      if (checkTableQuery(query.table, 'update')) {
        checkLiteralAgainstField(
          query.id,
          query.table,
          findPrimaryKey(view, query.table),
          'update.id',
          view,
          diagnostics,
        );
        walkData(query.data, query.table, 'update.data', view, diagnostics);
      }
      break;
    case 'delete':
      if (checkTableQuery(query.table, 'delete')) {
        checkLiteralAgainstField(
          query.id,
          query.table,
          findPrimaryKey(view, query.table),
          'delete.id',
          view,
          diagnostics,
        );
      }
      break;
    case 'count':
      if (checkTableQuery(query.table, 'count')) {
        if (query.filter) walkFilter(query.filter, query.table, 'count.filter', view, diagnostics);
      }
      break;
    case 'aggregate':
      if (checkTableQuery(query.table, 'aggregate')) {
        if (query.filter)
          walkFilter(query.filter, query.table, 'aggregate.filter', view, diagnostics);
        walkAggregates(query.aggregates, query.table, 'aggregate.aggregates', view, diagnostics);
      }
      break;
    case 'batch':
      query.items.forEach((item, i) => {
        const base = `batch.items[${i}]`;
        if (!checkTableQuery(item.table, base)) return;
        if (item.op === 'create')
          walkData(item.data, item.table, `${base}.data`, view, diagnostics);
        if (item.op === 'update') {
          checkLiteralAgainstField(
            item.id,
            item.table,
            findPrimaryKey(view, item.table),
            `${base}.id`,
            view,
            diagnostics,
          );
          walkData(item.data, item.table, `${base}.data`, view, diagnostics);
        }
        if (item.op === 'delete') {
          checkLiteralAgainstField(
            item.id,
            item.table,
            findPrimaryKey(view, item.table),
            `${base}.id`,
            view,
            diagnostics,
          );
        }
      });
      break;
    case 'resolveRefs':
      if (checkTableQuery(query.table, 'resolveRefs')) {
        const own = getField(view, query.table, query.reference as never);
        if (!own?.references) {
          diagnostics.push({
            path: 'resolveRefs.reference',
            code: 'VALIDATION_FAILED',
            message: `field "${query.reference}" is not a reference on table "${query.table}"`,
          });
        } else if (own.references.kind === 'platform-user') {
          diagnostics.push({
            path: 'resolveRefs.reference',
            code: 'VALIDATION_FAILED',
            message: 'platform-user references cannot be resolved via resolveRefs',
          });
        } else {
          const target = own.references.tableId;
          walkSelect(query.select, target, 'resolveRefs.select', view, diagnostics);
          query.keys.forEach((k, i) => {
            checkLiteralAgainstField(
              k,
              query.table,
              query.reference as never,
              `resolveRefs.keys[${i}]`,
              view,
              diagnostics,
            );
          });
        }
      }
      break;
  }

  if (diagnostics.length > 0) return { ok: false, diagnostics };
  return { ok: true, query, diagnostics: [] };
}

function findPrimaryKey(view: SchemaView, table: TableId): FieldId {
  const t = getTable(view, table);
  if (!t) return 'id' as FieldId;
  for (const [id, field] of Object.entries(t.fields)) {
    if (field.primaryKey) return id as FieldId;
  }
  // Fallback name used only for diagnostic path when schema has no PK marked;
  // checkLiteralAgainstField will then report unknown field if needed.
  return 'id' as FieldId;
}

/** Throw PlatformError if validation fails; returns the typed query on success. */
export function assertValidQuery(ast: unknown, options: ValidateQueryOptions): Query {
  const result = validateQuery(ast, options);
  if (!result.ok) {
    throw new PlatformError('VALIDATION_FAILED', 'Query validation failed', {
      details: { diagnostics: result.diagnostics },
    });
  }
  return result.query;
}
