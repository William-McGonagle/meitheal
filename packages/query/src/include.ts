import { z } from 'zod';
import { filterSchema, measureFilterDepth, countFilterNodes, type Filter } from './filter.js';
import { fieldIdSchema, referenceIdSchema, type FieldId, type ReferenceId } from './ids.js';
import {
  MAX_AST_DEPTH,
  MAX_INCLUDE_DEPTH,
  MAX_INCLUDES_PER_LEVEL,
  MAX_ORDERINGS,
  MAX_PAGE_SIZE,
  MAX_SELECTED_FIELDS,
} from './limits.js';
import { orderByItemSchema, type OrderByItem } from './ordering.js';

/**
 * Relation include by stable reference ID.
 * Same-db joins vs cross-db batched resolution is decided by the gateway/compiler;
 * this package only defines the AST shape and bounds.
 */
export type Include = {
  reference: ReferenceId;
  select?: FieldId[] | undefined;
  filter?: Filter | undefined;
  orderBy?: OrderByItem[] | undefined;
  include?: Include[] | undefined;
  limit?: number | undefined;
};

const includeInner: z.ZodType<Include> = z.lazy(() =>
  z
    .object({
      reference: referenceIdSchema,
      select: z.array(fieldIdSchema).max(MAX_SELECTED_FIELDS).optional(),
      filter: filterSchema.optional(),
      orderBy: z.array(orderByItemSchema).max(MAX_ORDERINGS).optional(),
      include: z.array(includeInner).max(MAX_INCLUDES_PER_LEVEL).optional(),
      limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
    })
    .strict(),
) as z.ZodType<Include>;

export function measureIncludeDepth(includes: readonly Include[] | undefined): number {
  if (includes === undefined || includes.length === 0) return 0;
  let max = 0;
  for (const inc of includes) {
    max = Math.max(max, 1 + measureIncludeDepth(inc.include));
  }
  return max;
}

export function countIncludeNodes(includes: readonly Include[] | undefined): number {
  if (includes === undefined) return 0;
  let n = 0;
  for (const inc of includes) {
    n += 1;
    if (inc.filter) n += countFilterNodes(inc.filter);
    n += countIncludeNodes(inc.include);
  }
  return n;
}

export const includeListSchema = z
  .array(includeInner)
  .max(MAX_INCLUDES_PER_LEVEL)
  .superRefine((includes, ctx) => {
    const depth = measureIncludeDepth(includes);
    if (depth > MAX_INCLUDE_DEPTH) {
      ctx.addIssue({
        code: 'custom',
        message: `include depth ${depth} exceeds max ${MAX_INCLUDE_DEPTH}`,
      });
    }
    for (const inc of includes) {
      if (inc.filter) {
        const fd = measureFilterDepth(inc.filter);
        if (fd > MAX_AST_DEPTH) {
          ctx.addIssue({
            code: 'custom',
            message: `include filter depth ${fd} exceeds max ${MAX_AST_DEPTH}`,
          });
        }
      }
    }
  });
