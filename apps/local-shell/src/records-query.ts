/** Local plain-JSON query shapes for the record browser (no Zod / @meitheal/query). */

export const PAGE_SIZE = 25;
export const MAX_PAGES = 20;
export const MAX_ROWS = 500;

export type SortDirection = 'asc' | 'desc';

export type FieldTypeKind =
  | 'uuid'
  | 'text'
  | 'integer'
  | 'bigint'
  | 'decimal'
  | 'boolean'
  | 'enum'
  | 'json'
  | 'timestamp'
  | 'date';

/** Types allowed as orderBy targets in the browser UI. */
const SORTABLE = new Set<FieldTypeKind>([
  'text',
  'integer',
  'timestamp',
  'date',
  'uuid',
  'boolean',
  'enum',
]);

export function isSortableFieldType(kind: FieldTypeKind | string): boolean {
  return SORTABLE.has(kind as FieldTypeKind);
}

export interface OrderByClause {
  field: string;
  direction: SortDirection;
}

export interface FindManyQueryJson {
  op: 'findMany';
  table: string;
  limit: number;
  cursor?: string;
  select?: string[];
  orderBy?: OrderByClause[];
}

export interface CountQueryJson {
  op: 'count';
  table: string;
}

export type ReadQueryJson = FindManyQueryJson | CountQueryJson;

export function buildCountQuery(table: string): CountQueryJson {
  return { op: 'count', table };
}

export function buildPageQuery(input: {
  table: string;
  limit?: number;
  cursor?: string | undefined;
  select?: string[] | undefined;
  orderBy?: OrderByClause | undefined;
}): FindManyQueryJson {
  const limit = input.limit ?? PAGE_SIZE;
  const query: FindManyQueryJson = { op: 'findMany', table: input.table, limit };
  if (input.cursor !== undefined && input.cursor.length > 0) {
    query.cursor = input.cursor;
  }
  if (input.select !== undefined && input.select.length > 0) {
    query.select = input.select;
  }
  if (input.orderBy !== undefined) {
    query.orderBy = [input.orderBy];
  }
  return query;
}

/** Whether another page may be requested given soft UI bounds and the gateway cursor. */
export function canLoadMore(state: {
  pagesLoaded: number;
  rowsLoaded: number;
  nextCursor: string | undefined;
  maxPages?: number;
  maxRows?: number;
}): boolean {
  if (state.nextCursor === undefined || state.nextCursor.length === 0) return false;
  const maxPages = state.maxPages ?? MAX_PAGES;
  const maxRows = state.maxRows ?? MAX_ROWS;
  if (state.pagesLoaded >= maxPages) return false;
  if (state.rowsLoaded >= maxRows) return false;
  return true;
}
