import { z } from 'zod';
import { fieldIdSchema, type FieldId } from './ids.js';
import { MAX_ORDERINGS } from './limits.js';

/**
 * NULL ordering for ORDER BY.
 *
 * Platform portable semantic (applied by `normalizeQuery` when `nulls` is omitted):
 *   - ASC  → NULLS FIRST
 *   - DESC → NULLS LAST
 *
 * Both SQLite (≥3.30) and PostgreSQL can express these identically via explicit
 * NULLS FIRST / NULLS LAST. Dialect defaults differ (Postgres ASC→LAST, SQLite
 * ASC→FIRST), so the AST never relies on an implicit dialect default — every
 * ordering emitted after normalize has an explicit `nulls` value.
 */
export const NULLS_ORDER = ['first', 'last'] as const;
export type NullsOrder = (typeof NULLS_ORDER)[number];

export const SORT_DIRECTION = ['asc', 'desc'] as const;
export type SortDirection = (typeof SORT_DIRECTION)[number];

export type OrderByItem = {
  field: FieldId;
  direction: SortDirection;
  /** Required after normalize; optional on input (filled by normalizeQuery). */
  nulls?: NullsOrder | undefined;
};

export const orderByItemSchema: z.ZodType<OrderByItem> = z
  .object({
    field: fieldIdSchema,
    direction: z.enum(SORT_DIRECTION),
    nulls: z.enum(NULLS_ORDER).optional(),
  })
  .strict() as z.ZodType<OrderByItem>;

export type NormalizedOrderByItem = {
  field: FieldId;
  direction: SortDirection;
  nulls: NullsOrder;
};

export const orderByListSchema = z.array(orderByItemSchema).max(MAX_ORDERINGS);

/** Platform default nulls placement for a direction. */
export function defaultNullsForDirection(direction: SortDirection): NullsOrder {
  return direction === 'asc' ? 'first' : 'last';
}

/**
 * Normalize an ordering list: fill missing nulls, append primary-key fields as
 * deterministic tiebreak (stable, never duplicates an existing field).
 */
export function normalizeOrdering(
  orderBy: readonly OrderByItem[] | undefined,
  primaryKeyFields: readonly FieldId[],
): NormalizedOrderByItem[] {
  const result: NormalizedOrderByItem[] = [];
  const seen = new Set<string>();

  for (const item of orderBy ?? []) {
    const nulls = item.nulls ?? defaultNullsForDirection(item.direction);
    result.push({ field: item.field, direction: item.direction, nulls });
    seen.add(item.field);
  }

  for (const pk of primaryKeyFields) {
    if (seen.has(pk)) continue;
    // Tiebreak: ASC + NULLS FIRST so equal sort keys yield a total order by PK.
    result.push({ field: pk, direction: 'asc', nulls: 'first' });
    seen.add(pk);
  }

  return result;
}
