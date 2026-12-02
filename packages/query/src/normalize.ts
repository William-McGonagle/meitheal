import type { Query } from './ast.js';
import type { Filter } from './filter.js';
import { resolveCaseMode } from './filter.js';
import type { FieldId, TableId } from './ids.js';
import type { Include } from './include.js';
import { DEFAULT_PAGE_SIZE } from './limits.js';
import {
  defaultNullsForDirection,
  normalizeOrdering,
  type NormalizedOrderByItem,
  type OrderByItem,
} from './ordering.js';
import { primaryKeyFields, type SchemaView } from './schema-view.js';

export type NormalizedFindMany = {
  op: 'findMany';
  table: TableId;
  filter?: Filter | undefined;
  orderBy: NormalizedOrderByItem[];
  select?: FieldId[] | undefined;
  include?: Include[] | undefined;
  limit: number;
  cursor?: string | undefined;
};

export type NormalizedQuery = Exclude<Query, { op: 'findMany' }> | NormalizedFindMany;

function normalizeFilterCase(filter: Filter): Filter {
  switch (filter.op) {
    case 'startsWith':
    case 'contains': {
      const caseSensitive = resolveCaseMode(filter.caseSensitive) === 'sensitive';
      return {
        op: filter.op,
        field: filter.field,
        value: filter.value,
        caseSensitive,
      };
    }
    case 'and':
    case 'or':
      return { op: filter.op, args: filter.args.map(normalizeFilterCase) };
    case 'not':
      return { op: 'not', arg: normalizeFilterCase(filter.arg) };
    default:
      return filter;
  }
}

function normalizeIncludes(includes: Include[] | undefined): Include[] | undefined {
  if (includes === undefined) return undefined;
  return includes.map((inc) => {
    const next: Include = { reference: inc.reference };
    if (inc.select !== undefined) next.select = [...inc.select];
    if (inc.filter !== undefined) next.filter = normalizeFilterCase(inc.filter);
    if (inc.orderBy !== undefined) {
      next.orderBy = inc.orderBy.map((o): OrderByItem => ({
        field: o.field,
        direction: o.direction,
        nulls: o.nulls ?? defaultNullsForDirection(o.direction),
      }));
    }
    if (inc.include !== undefined) {
      const nested = normalizeIncludes(inc.include);
      if (nested !== undefined) next.include = nested;
    }
    if (inc.limit !== undefined) next.limit = inc.limit;
    return next;
  });
}

export type NormalizeOptions = {
  /**
   * When provided, primary-key fields are appended as ordering tiebreak.
   * Without a schema view, normalize still fills nulls defaults but cannot
   * append PK tiebreak (caller should supply schemaView for findMany).
   */
  schemaView?: SchemaView | undefined;
};

/**
 * Normalize a query for hashing, cursor binding and compilation:
 * - fill default page size
 * - fill missing nulls (ASC→first, DESC→last)
 * - append primary-key ASC NULLS FIRST tiebreak when schemaView is present
 * - make caseSensitive explicit on text-match filters
 */
export function normalizeQuery(query: Query, options: NormalizeOptions = {}): NormalizedQuery {
  switch (query.op) {
    case 'findMany': {
      const pks =
        options.schemaView !== undefined ? primaryKeyFields(options.schemaView, query.table) : [];
      const orderBy = normalizeOrdering(query.orderBy, pks);
      const normalized: NormalizedFindMany = {
        op: 'findMany',
        table: query.table,
        orderBy,
        limit: query.limit ?? DEFAULT_PAGE_SIZE,
      };
      if (query.filter !== undefined) normalized.filter = normalizeFilterCase(query.filter);
      if (query.select !== undefined) normalized.select = [...query.select];
      if (query.include !== undefined) {
        const inc = normalizeIncludes(query.include);
        if (inc !== undefined) normalized.include = inc;
      }
      if (query.cursor !== undefined) normalized.cursor = query.cursor;
      return normalized;
    }
    case 'findById': {
      const out: typeof query = {
        op: 'findById',
        table: query.table,
        id: query.id,
      };
      if (query.select !== undefined) out.select = [...query.select];
      if (query.include !== undefined) {
        const inc = normalizeIncludes(query.include);
        if (inc !== undefined) out.include = inc;
      }
      return out;
    }
    case 'count': {
      if (query.filter === undefined) return { op: 'count', table: query.table };
      return { op: 'count', table: query.table, filter: normalizeFilterCase(query.filter) };
    }
    case 'aggregate': {
      if (query.filter === undefined) {
        return { op: 'aggregate', table: query.table, aggregates: query.aggregates };
      }
      return {
        op: 'aggregate',
        table: query.table,
        aggregates: query.aggregates,
        filter: normalizeFilterCase(query.filter),
      };
    }
    default:
      return query;
  }
}
