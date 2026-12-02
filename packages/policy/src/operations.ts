import { z } from 'zod';

/**
 * Closed set of grant operations. Unknown strings fail validation — never widen access.
 */
export const OPERATIONS = ['read', 'create', 'update', 'delete', 'invoke', 'admin'] as const;

export type Operation = (typeof OPERATIONS)[number];

export const operationSchema = z.enum(OPERATIONS);

export const operationsSchema = z
  .array(operationSchema)
  .min(1)
  .max(OPERATIONS.length)
  .superRefine((ops, ctx) => {
    const seen = new Set<Operation>();
    for (const op of ops) {
      if (seen.has(op)) {
        ctx.addIssue({ code: 'custom', message: `duplicate operation "${op}"` });
        return;
      }
      seen.add(op);
    }
  });

/** Lexicographically sorted unique operations (deterministic). */
export function normalizeOperations(ops: readonly Operation[]): Operation[] {
  return [...new Set(ops)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function unionOperations(a: readonly Operation[], b: readonly Operation[]): Operation[] {
  return normalizeOperations([...a, ...b]);
}

export function intersectOperations(a: readonly Operation[], b: readonly Operation[]): Operation[] {
  const bs = new Set(b);
  return normalizeOperations(a.filter((op) => bs.has(op)));
}
