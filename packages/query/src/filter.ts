import { z } from 'zod';
import { fieldIdSchema, type FieldId } from './ids.js';
import {
  MAX_AST_DEPTH,
  MAX_AST_NODES,
  MAX_IN_LIST_SIZE,
  MAX_TEXT_LITERAL_LENGTH,
} from './limits.js';
import { wireLiteralSchema, type WireLiteral } from './literals.js';

/**
 * Case-sensitivity for startsWith / contains.
 *
 * - Default / `caseSensitive: true`: exact code-unit match (case-sensitive).
 * - `caseSensitive: false`: ASCII-only case folding (A–Z ↔ a–z). Characters outside
 *   the ASCII letter range are compared exactly. Unicode case folding, locale-aware
 *   collation and Turkish-I semantics are NOT supported and are rejected by
 *   `assertQuerySupported` as CAPABILITY_UNAVAILABLE.
 */
export type CaseSensitivityMode = 'sensitive' | 'ascii-insensitive';

export function resolveCaseMode(caseSensitive: boolean | undefined): CaseSensitivityMode {
  return caseSensitive === false ? 'ascii-insensitive' : 'sensitive';
}

type FilterBase =
  | { op: 'eq'; field: FieldId; value: WireLiteral }
  | { op: 'ne'; field: FieldId; value: WireLiteral }
  | { op: 'lt'; field: FieldId; value: WireLiteral }
  | { op: 'lte'; field: FieldId; value: WireLiteral }
  | { op: 'gt'; field: FieldId; value: WireLiteral }
  | { op: 'gte'; field: FieldId; value: WireLiteral }
  | { op: 'in'; field: FieldId; values: WireLiteral[] }
  | { op: 'isNull'; field: FieldId }
  | { op: 'isNotNull'; field: FieldId }
  | {
      op: 'startsWith';
      field: FieldId;
      value: { type: 'text'; value: string };
      /** Default true. false → ASCII-only case fold (see module docs). */
      caseSensitive?: boolean | undefined;
    }
  | {
      op: 'contains';
      field: FieldId;
      value: { type: 'text'; value: string };
      /** Default true. false → ASCII-only case fold (see module docs). */
      caseSensitive?: boolean | undefined;
    }
  | { op: 'and'; args: Filter[] }
  | { op: 'or'; args: Filter[] }
  | { op: 'not'; arg: Filter };

export type Filter = FilterBase;

const textPrefixLiteral = z
  .object({
    type: z.literal('text'),
    value: z.string().max(MAX_TEXT_LITERAL_LENGTH),
  })
  .strict();

const filterInner: z.ZodType<Filter> = z.lazy(() =>
  z.discriminatedUnion('op', [
    z.object({ op: z.literal('eq'), field: fieldIdSchema, value: wireLiteralSchema }).strict(),
    z.object({ op: z.literal('ne'), field: fieldIdSchema, value: wireLiteralSchema }).strict(),
    z.object({ op: z.literal('lt'), field: fieldIdSchema, value: wireLiteralSchema }).strict(),
    z.object({ op: z.literal('lte'), field: fieldIdSchema, value: wireLiteralSchema }).strict(),
    z.object({ op: z.literal('gt'), field: fieldIdSchema, value: wireLiteralSchema }).strict(),
    z.object({ op: z.literal('gte'), field: fieldIdSchema, value: wireLiteralSchema }).strict(),
    z
      .object({
        op: z.literal('in'),
        field: fieldIdSchema,
        values: z.array(wireLiteralSchema).min(1).max(MAX_IN_LIST_SIZE),
      })
      .strict(),
    z.object({ op: z.literal('isNull'), field: fieldIdSchema }).strict(),
    z.object({ op: z.literal('isNotNull'), field: fieldIdSchema }).strict(),
    z
      .object({
        op: z.literal('startsWith'),
        field: fieldIdSchema,
        value: textPrefixLiteral,
        caseSensitive: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        op: z.literal('contains'),
        field: fieldIdSchema,
        value: textPrefixLiteral,
        caseSensitive: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        op: z.literal('and'),
        args: z.array(filterInner).min(1).max(MAX_AST_NODES),
      })
      .strict(),
    z
      .object({
        op: z.literal('or'),
        args: z.array(filterInner).min(1).max(MAX_AST_NODES),
      })
      .strict(),
    z.object({ op: z.literal('not'), arg: filterInner }).strict(),
  ]),
) as z.ZodType<Filter>;

export function measureFilterDepth(filter: Filter): number {
  switch (filter.op) {
    case 'and':
    case 'or':
      return 1 + Math.max(0, ...filter.args.map(measureFilterDepth));
    case 'not':
      return 1 + measureFilterDepth(filter.arg);
    default:
      return 1;
  }
}

export function countFilterNodes(filter: Filter): number {
  switch (filter.op) {
    case 'and':
    case 'or':
      return 1 + filter.args.reduce((n, a) => n + countFilterNodes(a), 0);
    case 'not':
      return 1 + countFilterNodes(filter.arg);
    default:
      return 1;
  }
}

/**
 * Strict filter schema with depth / node limits.
 * Type-mismatch checks against a schema view happen in `validateQuery`.
 */
export const filterSchema: z.ZodType<Filter> = filterInner.superRefine((filter, ctx) => {
  const depth = measureFilterDepth(filter);
  if (depth > MAX_AST_DEPTH) {
    ctx.addIssue({
      code: 'custom',
      message: `filter depth ${depth} exceeds max ${MAX_AST_DEPTH}`,
    });
  }
  const nodes = countFilterNodes(filter);
  if (nodes > MAX_AST_NODES) {
    ctx.addIssue({
      code: 'custom',
      message: `filter node count ${nodes} exceeds max ${MAX_AST_NODES}`,
    });
  }
});

/**
 * AND-compose two filters for policy row-filter injection.
 * `undefined` means unrestricted and is dropped.
 * Empty result (both undefined) returns undefined.
 */
export function combineFilters(a: Filter | undefined, b: Filter | undefined): Filter | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (a.op === 'and' && b.op === 'and') {
    return { op: 'and', args: [...a.args, ...b.args] };
  }
  if (a.op === 'and') return { op: 'and', args: [...a.args, b] };
  if (b.op === 'and') return { op: 'and', args: [a, ...b.args] };
  return { op: 'and', args: [a, b] };
}
