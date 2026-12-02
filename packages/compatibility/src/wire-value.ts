import { z } from 'zod';

/**
 * Bounded JSON-serializable scalar used inside adapter mappings (constants,
 * map cases, defaults). Mirrors query wire literals without importing Node.
 */
export const adapterScalarSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), value: z.string().max(4096) }).strict(),
  z.object({ type: z.literal('integer'), value: z.number().int().safe() }).strict(),
  z.object({ type: z.literal('bigint'), value: z.string().regex(/^-?\d+$/) }).strict(),
  z
    .object({
      type: z.literal('decimal'),
      value: z.string().regex(/^-?\d+(\.\d+)?$/),
    })
    .strict(),
  z.object({ type: z.literal('boolean'), value: z.boolean() }).strict(),
  z
    .object({
      type: z.literal('timestamp'),
      value: z.string().min(1).max(64),
    })
    .strict(),
  z
    .object({
      type: z.literal('uuid'),
      value: z
        .string()
        .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
    })
    .strict(),
  z.object({ type: z.literal('null') }).strict(),
]);

export type AdapterScalar = z.infer<typeof adapterScalarSchema>;

/** Structural equality for adapter scalars (no coercion). */
export function scalarsEqual(a: AdapterScalar, b: AdapterScalar): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'null' || b.type === 'null') return a.type === 'null' && b.type === 'null';
  return (a as { value: unknown }).value === (b as { value: unknown }).value;
}

/** Canonical key for use in Maps (type + value). */
export function scalarKey(v: AdapterScalar): string {
  if (v.type === 'null') return 'null';
  return `${v.type}:${JSON.stringify((v as { value: unknown }).value)}`;
}

/** Convert adapter scalar ↔ query wire literal shapes (identical tags). */
export function toWireLiteral(v: AdapterScalar): {
  type: string;
  value?: unknown;
} {
  if (v.type === 'null') return { type: 'null' };
  return { type: v.type, value: (v as { value: unknown }).value };
}

export function fromWireLiteral(lit: { type: string; value?: unknown }): AdapterScalar {
  if (lit.type === 'null') return { type: 'null' };
  return adapterScalarSchema.parse(lit);
}
