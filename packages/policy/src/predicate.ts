import { z } from 'zod';

/**
 * Bounded, declarative row-predicate AST. Never evaluates strings as code.
 *
 * Context refs resolve against the trusted evaluation context (actor identity),
 * not against request payloads.
 */

export const MAX_PREDICATE_DEPTH = 8;
export const MAX_PREDICATE_NODES = 64;
export const MAX_IN_VALUES = 64;
export const MAX_FIELD_ID_LENGTH = 128;

/** Stable field identifier (never a SQL expression). */
export const fieldIdSchema = z
  .string()
  .min(1)
  .max(MAX_FIELD_ID_LENGTH)
  .regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/, 'invalid field id');

export type FieldId = z.infer<typeof fieldIdSchema>;

const CONTEXT_REFS = ['actor.userId', 'actor.installationId', 'actor.serviceId'] as const;
export type ContextRefName = (typeof CONTEXT_REFS)[number];

export const contextRefSchema = z
  .object({
    ref: z.enum(CONTEXT_REFS),
  })
  .strict();
export type ContextRef = z.infer<typeof contextRefSchema>;

export const predicateLiteralSchema = z.union([
  z.string().max(4096),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
export type PredicateLiteral = z.infer<typeof predicateLiteralSchema>;

export const predicateValueSchema = z.union([predicateLiteralSchema, contextRefSchema]);
export type PredicateValue = z.infer<typeof predicateValueSchema>;

type RowPredicateBase =
  | { op: 'eq'; field: FieldId; value: PredicateValue }
  | { op: 'ne'; field: FieldId; value: PredicateValue }
  | { op: 'in'; field: FieldId; values: PredicateValue[] }
  | { op: 'isNull'; field: FieldId }
  | { op: 'and'; args: RowPredicate[] }
  | { op: 'or'; args: RowPredicate[] }
  | { op: 'not'; arg: RowPredicate };

export type RowPredicate = RowPredicateBase;

const rowPredicateInner: z.ZodType<RowPredicate> = z.lazy(() =>
  z.discriminatedUnion('op', [
    z
      .object({
        op: z.literal('eq'),
        field: fieldIdSchema,
        value: predicateValueSchema,
      })
      .strict(),
    z
      .object({
        op: z.literal('ne'),
        field: fieldIdSchema,
        value: predicateValueSchema,
      })
      .strict(),
    z
      .object({
        op: z.literal('in'),
        field: fieldIdSchema,
        values: z.array(predicateValueSchema).min(1).max(MAX_IN_VALUES),
      })
      .strict(),
    z
      .object({
        op: z.literal('isNull'),
        field: fieldIdSchema,
      })
      .strict(),
    z
      .object({
        op: z.literal('and'),
        args: z.array(rowPredicateInner).min(1).max(MAX_PREDICATE_NODES),
      })
      .strict(),
    z
      .object({
        op: z.literal('or'),
        args: z.array(rowPredicateInner).min(1).max(MAX_PREDICATE_NODES),
      })
      .strict(),
    z
      .object({
        op: z.literal('not'),
        arg: rowPredicateInner,
      })
      .strict(),
  ]),
);

function countNodes(pred: RowPredicate): number {
  switch (pred.op) {
    case 'eq':
    case 'ne':
    case 'isNull':
      return 1;
    case 'in':
      return 1;
    case 'and':
    case 'or':
      return 1 + pred.args.reduce((n, a) => n + countNodes(a), 0);
    case 'not':
      return 1 + countNodes(pred.arg);
  }
}

function measureDepth(pred: RowPredicate): number {
  switch (pred.op) {
    case 'eq':
    case 'ne':
    case 'in':
    case 'isNull':
      return 1;
    case 'and':
    case 'or':
      return 1 + Math.max(0, ...pred.args.map(measureDepth));
    case 'not':
      return 1 + measureDepth(pred.arg);
  }
}

/**
 * Strict Zod schema for a row predicate with depth and node-count limits.
 * Malformed or oversized predicates fail closed (validation error).
 */
export const rowPredicateSchema: z.ZodType<RowPredicate> = rowPredicateInner.superRefine(
  (pred, ctx) => {
    const depth = measureDepth(pred);
    if (depth > MAX_PREDICATE_DEPTH) {
      ctx.addIssue({
        code: 'custom',
        message: `row predicate depth ${depth} exceeds max ${MAX_PREDICATE_DEPTH}`,
      });
    }
    const nodes = countNodes(pred);
    if (nodes > MAX_PREDICATE_NODES) {
      ctx.addIssue({
        code: 'custom',
        message: `row predicate node count ${nodes} exceeds max ${MAX_PREDICATE_NODES}`,
      });
    }
  },
);

/** Nullable form used on grants: null means all rows. */
export const nullableRowPredicateSchema = rowPredicateSchema.nullable();

export interface PredicateContext {
  readonly userId?: string | undefined;
  readonly installationId?: string | undefined;
  readonly serviceId?: string | undefined;
}

function resolveValue(
  value: PredicateValue,
  context: PredicateContext,
): PredicateLiteral | undefined {
  if (value !== null && typeof value === 'object' && 'ref' in value) {
    switch (value.ref) {
      case 'actor.userId':
        return context.userId ?? undefined;
      case 'actor.installationId':
        return context.installationId ?? undefined;
      case 'actor.serviceId':
        return context.serviceId ?? undefined;
    }
  }
  return value as PredicateLiteral;
}

/**
 * Pure in-memory evaluation of a row predicate against a plain row object.
 * Missing context refs make comparison predicates false (fail closed).
 * Returns false for unknown field access that cannot be decided safely when
 * the field is absent and the op is not isNull.
 */
export function evaluateRowPredicate(
  predicate: RowPredicate,
  row: Readonly<Record<string, unknown>>,
  context: PredicateContext = {},
): boolean {
  switch (predicate.op) {
    case 'eq': {
      const expected = resolveValue(predicate.value, context);
      if (expected === undefined) return false;
      return Object.hasOwn(row, predicate.field) && row[predicate.field] === expected;
    }
    case 'ne': {
      const expected = resolveValue(predicate.value, context);
      if (expected === undefined) return false;
      return Object.hasOwn(row, predicate.field) && row[predicate.field] !== expected;
    }
    case 'in': {
      if (!Object.hasOwn(row, predicate.field)) return false;
      const actual = row[predicate.field];
      for (const v of predicate.values) {
        const expected = resolveValue(v, context);
        if (expected === undefined) continue;
        if (actual === expected) return true;
      }
      return false;
    }
    case 'isNull':
      return !Object.hasOwn(row, predicate.field) || row[predicate.field] === null;
    case 'and':
      return predicate.args.every((a) => evaluateRowPredicate(a, row, context));
    case 'or':
      return predicate.args.some((a) => evaluateRowPredicate(a, row, context));
    case 'not':
      return !evaluateRowPredicate(predicate.arg, row, context);
  }
}

/**
 * OR-combine predicates for grant union within a subject.
 * `null` means unrestricted (all rows) and absorbs the OR.
 */
export function orPredicates(a: RowPredicate | null, b: RowPredicate | null): RowPredicate | null {
  if (a === null || b === null) return null;
  return { op: 'or', args: [a, b] };
}

/**
 * AND-combine predicates for principal intersection.
 * `null` means unrestricted and is dropped from the AND.
 */
export function andPredicates(a: RowPredicate | null, b: RowPredicate | null): RowPredicate | null {
  if (a === null) return b;
  if (b === null) return a;
  return { op: 'and', args: [a, b] };
}
