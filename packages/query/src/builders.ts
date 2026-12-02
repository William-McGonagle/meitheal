import {
  wireBigintSchema,
  wireDecimalSchema,
  wireTimestampSchema,
  type JsonValue,
} from '@meitheal/contracts';
import type {
  AggregateQuery,
  BatchItem,
  BatchQuery,
  CountQuery,
  CreateQuery,
  DeleteQuery,
  FindByIdQuery,
  FindManyQuery,
  Query,
  ResolveRefsQuery,
  UpdateQuery,
} from './ast.js';
import type { AggregateExpr } from './aggregate.js';
import type { Filter } from './filter.js';
import {
  fieldIdSchema,
  referenceIdSchema,
  tableIdSchema,
  type FieldId,
  type TableId,
} from './ids.js';
import type { Include } from './include.js';
import type { WireLiteral } from './literals.js';
import type { OrderByItem } from './ordering.js';

function asTable(table: string): TableId {
  return tableIdSchema.parse(table);
}

function asField(field: string): FieldId {
  return fieldIdSchema.parse(field);
}

/** Filter builders (`f.eq`, `f.and`, …). */
export const f = {
  eq: (field: string, value: WireLiteral): Filter => ({
    op: 'eq',
    field: asField(field),
    value,
  }),
  ne: (field: string, value: WireLiteral): Filter => ({
    op: 'ne',
    field: asField(field),
    value,
  }),
  lt: (field: string, value: WireLiteral): Filter => ({
    op: 'lt',
    field: asField(field),
    value,
  }),
  lte: (field: string, value: WireLiteral): Filter => ({
    op: 'lte',
    field: asField(field),
    value,
  }),
  gt: (field: string, value: WireLiteral): Filter => ({
    op: 'gt',
    field: asField(field),
    value,
  }),
  gte: (field: string, value: WireLiteral): Filter => ({
    op: 'gte',
    field: asField(field),
    value,
  }),
  in: (field: string, values: WireLiteral[]): Filter => ({
    op: 'in',
    field: asField(field),
    values,
  }),
  isNull: (field: string): Filter => ({ op: 'isNull', field: asField(field) }),
  isNotNull: (field: string): Filter => ({ op: 'isNotNull', field: asField(field) }),
  startsWith: (field: string, value: string, options: { caseSensitive?: boolean } = {}): Filter => {
    const node: Filter = {
      op: 'startsWith',
      field: asField(field),
      value: { type: 'text', value },
    };
    if (options.caseSensitive !== undefined) {
      return { ...node, caseSensitive: options.caseSensitive };
    }
    return node;
  },
  contains: (field: string, value: string, options: { caseSensitive?: boolean } = {}): Filter => {
    const node: Filter = {
      op: 'contains',
      field: asField(field),
      value: { type: 'text', value },
    };
    if (options.caseSensitive !== undefined) {
      return { ...node, caseSensitive: options.caseSensitive };
    }
    return node;
  },
  and: (...args: Filter[]): Filter => {
    if (args.length === 0) throw new Error('f.and requires at least one argument');
    return { op: 'and', args };
  },
  or: (...args: Filter[]): Filter => {
    if (args.length === 0) throw new Error('f.or requires at least one argument');
    return { op: 'or', args };
  },
  not: (arg: Filter): Filter => ({ op: 'not', arg }),
} as const;

export type OrderByInput = {
  field: string;
  direction: OrderByItem['direction'];
  nulls?: OrderByItem['nulls'];
};

export type FindManyOptions = {
  filter?: Filter;
  orderBy?: OrderByInput[];
  select?: string[];
  include?: Include[];
  limit?: number;
  cursor?: string;
};

function mapOrderBy(orderBy: OrderByInput[] | undefined): OrderByItem[] | undefined {
  if (orderBy === undefined) return undefined;
  return orderBy.map((o) => {
    const item: OrderByItem = { field: asField(o.field), direction: o.direction };
    if (o.nulls !== undefined) item.nulls = o.nulls;
    return item;
  });
}

export type FindByIdOptions = {
  select?: string[];
  include?: Include[];
};

export type CreateOptions = {
  idempotencyKey?: string;
  outbox?: { eventType: string; payload: JsonValue };
};

export type UpdateOptions = {
  expectedRevision?: string;
  idempotencyKey?: string;
  outbox?: { eventType: string; payload: JsonValue };
};

export type DeleteOptions = {
  expectedRevision?: string;
  idempotencyKey?: string;
  outbox?: { eventType: string; payload: JsonValue };
};

function mapSelect(select: string[] | undefined): FieldId[] | undefined {
  if (select === undefined) return undefined;
  return select.map(asField);
}

/** Query operation builders (`q.findMany`, `q.create`, …). */
export const q = {
  findById: (table: string, id: WireLiteral, options: FindByIdOptions = {}): FindByIdQuery => {
    const query: FindByIdQuery = { op: 'findById', table: asTable(table), id };
    const select = mapSelect(options.select);
    if (select !== undefined) query.select = select;
    if (options.include !== undefined) query.include = options.include;
    return query;
  },

  findMany: (table: string, options: FindManyOptions = {}): FindManyQuery => {
    const query: FindManyQuery = { op: 'findMany', table: asTable(table) };
    if (options.filter !== undefined) query.filter = options.filter;
    const orderBy = mapOrderBy(options.orderBy);
    if (orderBy !== undefined) query.orderBy = orderBy;
    const select = mapSelect(options.select);
    if (select !== undefined) query.select = select;
    if (options.include !== undefined) query.include = options.include;
    if (options.limit !== undefined) query.limit = options.limit;
    if (options.cursor !== undefined) query.cursor = options.cursor;
    return query;
  },

  create: (
    table: string,
    data: Record<string, WireLiteral>,
    options: CreateOptions = {},
  ): CreateQuery => {
    const query: CreateQuery = { op: 'create', table: asTable(table), data };
    if (options.idempotencyKey !== undefined) query.idempotencyKey = options.idempotencyKey;
    if (options.outbox !== undefined) query.outbox = options.outbox;
    return query;
  },

  update: (
    table: string,
    id: WireLiteral,
    data: Record<string, WireLiteral>,
    options: UpdateOptions = {},
  ): UpdateQuery => {
    const query: UpdateQuery = { op: 'update', table: asTable(table), id, data };
    if (options.expectedRevision !== undefined) query.expectedRevision = options.expectedRevision;
    if (options.idempotencyKey !== undefined) query.idempotencyKey = options.idempotencyKey;
    if (options.outbox !== undefined) query.outbox = options.outbox;
    return query;
  },

  delete: (table: string, id: WireLiteral, options: DeleteOptions = {}): DeleteQuery => {
    const query: DeleteQuery = { op: 'delete', table: asTable(table), id };
    if (options.expectedRevision !== undefined) query.expectedRevision = options.expectedRevision;
    if (options.idempotencyKey !== undefined) query.idempotencyKey = options.idempotencyKey;
    if (options.outbox !== undefined) query.outbox = options.outbox;
    return query;
  },

  count: (table: string, options: { filter?: Filter } = {}): CountQuery => {
    const query: CountQuery = { op: 'count', table: asTable(table) };
    if (options.filter !== undefined) query.filter = options.filter;
    return query;
  },

  aggregate: (
    table: string,
    aggregates: AggregateExpr[],
    options: { filter?: Filter } = {},
  ): AggregateQuery => {
    const query: AggregateQuery = {
      op: 'aggregate',
      table: asTable(table),
      aggregates,
    };
    if (options.filter !== undefined) query.filter = options.filter;
    return query;
  },

  batch: (items: BatchItem[]): BatchQuery => ({ op: 'batch', items }),

  resolveRefs: (
    table: string,
    reference: string,
    keys: WireLiteral[],
    options: { select?: string[] } = {},
  ): ResolveRefsQuery => {
    const query: ResolveRefsQuery = {
      op: 'resolveRefs',
      table: asTable(table),
      reference: referenceIdSchema.parse(reference),
      keys,
    };
    const select = mapSelect(options.select);
    if (select !== undefined) query.select = select;
    return query;
  },
} as const;

/** Tagged literal helpers. */
export const lit = {
  text: (value: string): WireLiteral => ({ type: 'text', value }),
  integer: (value: number): WireLiteral => ({ type: 'integer', value }),
  bigint: (value: string): WireLiteral => ({
    type: 'bigint',
    value: wireBigintSchema.parse(value),
  }),
  decimal: (value: string): WireLiteral => ({
    type: 'decimal',
    value: wireDecimalSchema.parse(value),
  }),
  boolean: (value: boolean): WireLiteral => ({ type: 'boolean', value }),
  timestamp: (value: string): WireLiteral => ({
    type: 'timestamp',
    value: wireTimestampSchema.parse(value),
  }),
  uuid: (value: string): WireLiteral => ({ type: 'uuid', value }),
  json: (value: JsonValue): WireLiteral => ({ type: 'json', value }),
  null: (): WireLiteral => ({ type: 'null' }),
} as const;

export type { Query };
