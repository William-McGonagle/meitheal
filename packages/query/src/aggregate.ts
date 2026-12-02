import { z } from 'zod';
import { aggregateAliasSchema, fieldIdSchema, type AggregateAlias, type FieldId } from './ids.js';
import { MAX_AGGREGATES } from './limits.js';

export const AGGREGATE_FNS = ['count', 'sum', 'min', 'max', 'avg'] as const;
export type AggregateFn = (typeof AGGREGATE_FNS)[number];

/**
 * Aggregate expression.
 *
 * - count: field optional (omit = COUNT(*)); NULLs are skipped when field is set.
 * - sum: integer | bigint | decimal only. Bigint overflow is a runtime error
 *   (exact arithmetic; never wraps). Documented as CAPABILITY_UNAVAILABLE if a
 *   dialect cannot detect overflow.
 * - min/max: orderable scalar types only (not boolean/json).
 * - avg: decimal fields only. Avg of integer/bigint is rejected (no float inventing).
 * - Empty input set: count → 0; sum/min/max/avg → null (SQL NULL, 3-valued).
 */
export type AggregateExpr =
  | { fn: 'count'; alias: AggregateAlias; field?: FieldId | undefined }
  | { fn: 'sum'; alias: AggregateAlias; field: FieldId }
  | { fn: 'min'; alias: AggregateAlias; field: FieldId }
  | { fn: 'max'; alias: AggregateAlias; field: FieldId }
  | { fn: 'avg'; alias: AggregateAlias; field: FieldId };

export const aggregateExprSchema = z.discriminatedUnion('fn', [
  z
    .object({
      fn: z.literal('count'),
      alias: aggregateAliasSchema,
      field: fieldIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      fn: z.literal('sum'),
      alias: aggregateAliasSchema,
      field: fieldIdSchema,
    })
    .strict(),
  z
    .object({
      fn: z.literal('min'),
      alias: aggregateAliasSchema,
      field: fieldIdSchema,
    })
    .strict(),
  z
    .object({
      fn: z.literal('max'),
      alias: aggregateAliasSchema,
      field: fieldIdSchema,
    })
    .strict(),
  z
    .object({
      fn: z.literal('avg'),
      alias: aggregateAliasSchema,
      field: fieldIdSchema,
    })
    .strict(),
]) as z.ZodType<AggregateExpr>;

export const aggregateListSchema = z
  .array(aggregateExprSchema)
  .min(1)
  .max(MAX_AGGREGATES)
  .superRefine((list, ctx) => {
    const aliases = new Set<string>();
    for (const expr of list) {
      if (aliases.has(expr.alias)) {
        ctx.addIssue({
          code: 'custom',
          message: `duplicate aggregate alias "${expr.alias}"`,
        });
      }
      aliases.add(expr.alias);
    }
  });
