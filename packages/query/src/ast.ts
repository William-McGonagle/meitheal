import { IdempotencyKey, cursorSchema, jsonValueSchema, type JsonValue } from '@meitheal/contracts';
import { z } from 'zod';
import { aggregateListSchema, type AggregateExpr } from './aggregate.js';
import { filterSchema, type Filter } from './filter.js';
import {
  fieldIdSchema,
  referenceIdSchema,
  tableIdSchema,
  type FieldId,
  type ReferenceId,
  type TableId,
} from './ids.js';
import { includeListSchema, type Include } from './include.js';
import {
  DEFAULT_PAGE_SIZE,
  MAX_BATCH_SIZE,
  MAX_DATA_FIELDS,
  MAX_ORDERINGS,
  MAX_PAGE_SIZE,
  MAX_RESOLVE_REFS_KEYS,
  MAX_SELECTED_FIELDS,
} from './limits.js';
import { wireLiteralSchema, type WireLiteral } from './literals.js';
import { orderByItemSchema, type OrderByItem } from './ordering.js';

/** Same-DB transactional outbox attachment on a write (atomic with the mutation). */
export const outboxAttachSchema = z
  .object({
    eventType: z.string().min(1).max(256),
    payload: jsonValueSchema,
  })
  .strict();
export type OutboxAttach = { eventType: string; payload: JsonValue };

const selectSchema = z.array(fieldIdSchema).max(MAX_SELECTED_FIELDS);
const dataMapSchema = z.record(fieldIdSchema, wireLiteralSchema).superRefine((data, ctx) => {
  if (Object.keys(data).length > MAX_DATA_FIELDS) {
    ctx.addIssue({
      code: 'custom',
      message: `data field count exceeds max ${MAX_DATA_FIELDS}`,
    });
  }
  if (Object.keys(data).length === 0) {
    ctx.addIssue({ code: 'custom', message: 'data must contain at least one field' });
  }
});

/** Revision token for conditional update/delete (opaque string, typically a decimal revision). */
export const revisionSchema = z.string().min(1).max(64);
export type Revision = z.infer<typeof revisionSchema>;

export type FindByIdQuery = {
  op: 'findById';
  table: TableId;
  id: WireLiteral;
  select?: FieldId[] | undefined;
  include?: Include[] | undefined;
};

export type FindManyQuery = {
  op: 'findMany';
  table: TableId;
  filter?: Filter | undefined;
  orderBy?: OrderByItem[] | undefined;
  select?: FieldId[] | undefined;
  include?: Include[] | undefined;
  /** Page size; default DEFAULT_PAGE_SIZE, max MAX_PAGE_SIZE. No offset pagination. */
  limit?: number | undefined;
  cursor?: string | undefined;
};

export type CreateQuery = {
  op: 'create';
  table: TableId;
  data: Record<string, WireLiteral>;
  idempotencyKey?: string | undefined;
  /** Written to `_platform_outbox` in the same transaction as the create. */
  outbox?: OutboxAttach | undefined;
};

export type UpdateQuery = {
  op: 'update';
  table: TableId;
  id: WireLiteral;
  data: Record<string, WireLiteral>;
  /** When set, update succeeds only if the row's revision matches (conditional update). */
  expectedRevision?: string | undefined;
  idempotencyKey?: string | undefined;
  /** Written to `_platform_outbox` in the same transaction as the update. */
  outbox?: OutboxAttach | undefined;
};

export type DeleteQuery = {
  op: 'delete';
  table: TableId;
  id: WireLiteral;
  expectedRevision?: string | undefined;
  idempotencyKey?: string | undefined;
  /** Written to `_platform_outbox` in the same transaction as the delete. */
  outbox?: OutboxAttach | undefined;
};

export type CountQuery = {
  op: 'count';
  table: TableId;
  filter?: Filter | undefined;
};

export type AggregateQuery = {
  op: 'aggregate';
  table: TableId;
  filter?: Filter | undefined;
  aggregates: AggregateExpr[];
};

export type BatchItem = CreateQuery | UpdateQuery | DeleteQuery;

export type BatchQuery = {
  op: 'batch';
  /** Bounded list of create/update/delete on the same database. */
  items: BatchItem[];
};

/**
 * Explicit batched reference resolution (same-db or cross-db).
 * Keys are FK values; the gateway authorizes the target hop and reports dangling refs.
 * Not a federated join — each batch resolves against one target table/database.
 */
export type ResolveRefsQuery = {
  op: 'resolveRefs';
  /** Table that owns the FK field (`reference`). */
  table: TableId;
  reference: ReferenceId;
  keys: WireLiteral[];
  select?: FieldId[] | undefined;
};

export type Query =
  | FindByIdQuery
  | FindManyQuery
  | CreateQuery
  | UpdateQuery
  | DeleteQuery
  | CountQuery
  | AggregateQuery
  | BatchQuery
  | ResolveRefsQuery;

const findByIdSchema = z
  .object({
    op: z.literal('findById'),
    table: tableIdSchema,
    id: wireLiteralSchema,
    select: selectSchema.optional(),
    include: includeListSchema.optional(),
  })
  .strict();

const findManySchema = z
  .object({
    op: z.literal('findMany'),
    table: tableIdSchema,
    filter: filterSchema.optional(),
    orderBy: z.array(orderByItemSchema).max(MAX_ORDERINGS).optional(),
    select: selectSchema.optional(),
    include: includeListSchema.optional(),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
    cursor: cursorSchema.optional(),
  })
  .strict();

const createSchema = z
  .object({
    op: z.literal('create'),
    table: tableIdSchema,
    data: dataMapSchema,
    idempotencyKey: IdempotencyKey.optional(),
    outbox: outboxAttachSchema.optional(),
  })
  .strict();

const updateSchema = z
  .object({
    op: z.literal('update'),
    table: tableIdSchema,
    id: wireLiteralSchema,
    data: dataMapSchema,
    expectedRevision: revisionSchema.optional(),
    idempotencyKey: IdempotencyKey.optional(),
    outbox: outboxAttachSchema.optional(),
  })
  .strict();

const deleteSchema = z
  .object({
    op: z.literal('delete'),
    table: tableIdSchema,
    id: wireLiteralSchema,
    expectedRevision: revisionSchema.optional(),
    idempotencyKey: IdempotencyKey.optional(),
    outbox: outboxAttachSchema.optional(),
  })
  .strict();

const countSchema = z
  .object({
    op: z.literal('count'),
    table: tableIdSchema,
    filter: filterSchema.optional(),
  })
  .strict();

const aggregateSchema = z
  .object({
    op: z.literal('aggregate'),
    table: tableIdSchema,
    filter: filterSchema.optional(),
    aggregates: aggregateListSchema,
  })
  .strict();

const batchItemSchema = z.discriminatedUnion('op', [createSchema, updateSchema, deleteSchema]);

const batchSchema = z
  .object({
    op: z.literal('batch'),
    items: z.array(batchItemSchema).min(1).max(MAX_BATCH_SIZE),
  })
  .strict()
  .superRefine((batch, ctx) => {
    const keys = new Set<string>();
    for (const item of batch.items) {
      if (item.idempotencyKey !== undefined) {
        if (keys.has(item.idempotencyKey)) {
          ctx.addIssue({
            code: 'custom',
            message: `duplicate idempotency key "${item.idempotencyKey}" in batch`,
          });
        }
        keys.add(item.idempotencyKey);
      }
    }
  });

const resolveRefsSchema = z
  .object({
    op: z.literal('resolveRefs'),
    table: tableIdSchema,
    reference: referenceIdSchema,
    keys: z.array(wireLiteralSchema).min(1).max(MAX_RESOLVE_REFS_KEYS),
    select: selectSchema.optional(),
  })
  .strict();

/**
 * Bounded, serializable, dialect-neutral query AST.
 * Targets use stable table/field IDs — never physical names or raw SQL.
 */
export const querySchema = z.discriminatedUnion('op', [
  findByIdSchema,
  findManySchema,
  createSchema,
  updateSchema,
  deleteSchema,
  countSchema,
  aggregateSchema,
  batchSchema,
  resolveRefsSchema,
]) as z.ZodType<Query>;

export { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE };
