import {
  jsonValueSchema,
  wireBigintSchema,
  wireDecimalSchema,
  wireTimestampSchema,
  type JsonValue,
} from '@meitheal/contracts';
import { z } from 'zod';
import { MAX_JSON_LITERAL_NODES, MAX_TEXT_LITERAL_LENGTH } from './limits.js';

/**
 * Wire types that appear as tagged literals in the query AST.
 * Compilers bind parameters from these tags — never from untyped JSON.
 */
export const WIRE_TYPES = [
  'text',
  'integer',
  'bigint',
  'decimal',
  'boolean',
  'timestamp',
  'uuid',
  'json',
  'null',
] as const;
export type WireType = (typeof WIRE_TYPES)[number];

/** Field wire types (null is a value, not a field type). */
export const FIELD_WIRE_TYPES = [
  'text',
  'integer',
  'bigint',
  'decimal',
  'boolean',
  'timestamp',
  'uuid',
  'json',
] as const;
export type FieldWireType = (typeof FIELD_WIRE_TYPES)[number];

const uuidSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    'must be a UUID',
  );

function countJsonNodes(value: JsonValue): number {
  if (value === null || typeof value !== 'object') return 1;
  if (Array.isArray(value)) {
    let n = 1;
    for (const item of value) n += countJsonNodes(item);
    return n;
  }
  let n = 1;
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (child !== undefined) n += countJsonNodes(child);
  }
  return n;
}

/**
 * Tagged literal. Comparison between mismatched tags is a validation error.
 * Hostile strings (quotes, SQL fragments, NUL bytes) are data only — never code.
 */
export const wireLiteralSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('text'),
      value: z.string().max(MAX_TEXT_LITERAL_LENGTH),
    })
    .strict(),
  z
    .object({
      type: z.literal('integer'),
      value: z.number().int().safe(),
    })
    .strict(),
  z
    .object({
      type: z.literal('bigint'),
      value: wireBigintSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('decimal'),
      value: wireDecimalSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('boolean'),
      value: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('timestamp'),
      value: wireTimestampSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('uuid'),
      value: uuidSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('json'),
      value: jsonValueSchema,
    })
    .strict()
    .superRefine((lit, ctx) => {
      const nodes = countJsonNodes(lit.value);
      if (nodes > MAX_JSON_LITERAL_NODES) {
        ctx.addIssue({
          code: 'custom',
          message: `json literal node count ${nodes} exceeds max ${MAX_JSON_LITERAL_NODES}`,
        });
      }
    }),
  z.object({ type: z.literal('null') }).strict(),
]);

export type WireLiteral = z.infer<typeof wireLiteralSchema>;

/** Types that may appear in equality / inequality / in-list comparisons. */
export const COMPARABLE_WIRE_TYPES: ReadonlySet<WireType> = new Set([
  'text',
  'integer',
  'bigint',
  'decimal',
  'boolean',
  'timestamp',
  'uuid',
  'null',
]);

/** Types that support ordered comparison (lt/lte/gt/gte) and min/max. */
export const ORDERABLE_WIRE_TYPES: ReadonlySet<FieldWireType> = new Set([
  'text',
  'integer',
  'bigint',
  'decimal',
  'timestamp',
  'uuid',
]);

/** Types that support sum. */
export const SUMMABLE_WIRE_TYPES: ReadonlySet<FieldWireType> = new Set([
  'integer',
  'bigint',
  'decimal',
]);

/**
 * Avg is defined only for decimal: result is exact decimal (platform-normalized).
 * Avg of integer/bigint is rejected (would invent float semantics).
 */
export const AVG_WIRE_TYPES: ReadonlySet<FieldWireType> = new Set(['decimal']);

export function literalWireType(lit: WireLiteral): WireType {
  return lit.type;
}

/** True when a literal is compatible with a field's wire type (null matches any nullable). */
export function literalMatchesFieldType(
  lit: WireLiteral,
  fieldType: FieldWireType,
  nullable: boolean,
): boolean {
  if (lit.type === 'null') return nullable;
  return lit.type === fieldType;
}
