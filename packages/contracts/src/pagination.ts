import { z } from 'zod';

export const MAX_PAGE_LIMIT = 1000;
export const DEFAULT_PAGE_LIMIT = 100;

/** Cursors are opaque to callers; only the issuing runtime may interpret them. */
export const cursorSchema = z.string().min(1).max(2048).brand<'Cursor'>();
export type Cursor = z.infer<typeof cursorSchema>;

export const pageRequestSchema = z.object({
  limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  cursor: cursorSchema.optional(),
});
export type PageRequest = z.input<typeof pageRequestSchema>;

export function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item).max(MAX_PAGE_LIMIT),
    nextCursor: cursorSchema.nullable(),
  });
}

export interface Page<T> {
  items: T[];
  /** null when there are no further results. */
  nextCursor: Cursor | null;
}
