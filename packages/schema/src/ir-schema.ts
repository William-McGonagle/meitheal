import { SchemaId, isJsonValue, semverSchema } from '@meitheal/contracts';
import { z } from 'zod';
import {
  CHECK_ID_PATTERN,
  FIELD_ID_PATTERN,
  INDEX_ID_PATTERN,
  MAX_DECIMAL_PRECISION,
  MAX_ENUM_VALUE_LENGTH,
  MAX_ENUM_VALUES,
  MAX_INDEX_COLUMNS,
  MIN_DECIMAL_PRECISION,
  MIN_DECIMAL_SCALE,
  NAME_PATTERN,
  TABLE_ID_PATTERN,
} from './limits.js';
import type { SchemaIR } from './ir-types.js';

const nameSchema = z.string().regex(NAME_PATTERN);
const tableIdSchema = z.string().regex(TABLE_ID_PATTERN);
const fieldIdSchema = z.string().regex(FIELD_ID_PATTERN);
const indexIdSchema = z.string().regex(INDEX_ID_PATTERN);
const checkIdSchema = z.string().regex(CHECK_ID_PATTERN);

const fieldTypeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('uuid') }),
  z.object({ kind: z.literal('text') }),
  z.object({ kind: z.literal('integer') }),
  z.object({ kind: z.literal('bigint') }),
  z.object({
    kind: z.literal('decimal'),
    precision: z.number().int().min(MIN_DECIMAL_PRECISION).max(MAX_DECIMAL_PRECISION),
    scale: z.number().int().min(MIN_DECIMAL_SCALE),
  }),
  z.object({ kind: z.literal('boolean') }),
  z.object({
    kind: z.literal('enum'),
    values: z.array(z.string().min(1).max(MAX_ENUM_VALUE_LENGTH)).min(1).max(MAX_ENUM_VALUES),
  }),
  z.object({ kind: z.literal('json') }),
  z.object({ kind: z.literal('timestamp') }),
  z.object({ kind: z.literal('date') }),
]);

const defaultValueSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('literal'),
    value: z.union([z.string(), z.number(), z.boolean()]),
  }),
  z.object({
    kind: z.literal('generated'),
    value: z.enum(['uuid', 'now']),
  }),
]);

const onDeleteSchema = z.enum(['restrict', 'set-null', 'cascade']);

const referenceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('same-db'),
    tableId: tableIdSchema,
    onDelete: onDeleteSchema,
    cascadeRisky: z.boolean(),
  }),
  z.object({
    kind: z.literal('cross-db'),
    schemaId: SchemaId,
    tableId: tableIdSchema,
    onDelete: onDeleteSchema,
    cascadeRisky: z.boolean(),
  }),
  z.object({
    kind: z.literal('platform-user'),
    onDelete: onDeleteSchema,
    cascadeRisky: z.boolean(),
  }),
]);

const fieldIrSchema = z
  .object({
    id: fieldIdSchema,
    name: nameSchema,
    type: fieldTypeSchema,
    nullable: z.boolean(),
    unique: z.boolean(),
    default: defaultValueSchema.optional(),
    references: referenceSchema.optional(),
  })
  .strict();

const indexIrSchema = z
  .object({
    id: indexIdSchema,
    name: nameSchema,
    fieldIds: z.array(fieldIdSchema).min(1).max(MAX_INDEX_COLUMNS),
    unique: z.boolean(),
  })
  .strict();

const literalScalar = z.union([z.string(), z.number(), z.boolean()]);

type CheckZod = z.ZodType;

const checkConstraintSchema: CheckZod = z.lazy(() =>
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('comparison'),
        fieldId: fieldIdSchema,
        op: z.enum(['eq', 'neq', 'lt', 'lte', 'gt', 'gte']),
        value: literalScalar,
      })
      .strict(),
    z
      .object({
        kind: z.literal('in-set'),
        fieldId: fieldIdSchema,
        values: z.array(literalScalar).min(1).max(64),
      })
      .strict(),
    z.object({ kind: z.literal('not-null'), fieldId: fieldIdSchema }).strict(),
    z
      .object({
        kind: z.literal('length'),
        fieldId: fieldIdSchema,
        min: z.number().int().min(0).optional(),
        max: z.number().int().min(0).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('and'),
        children: z.array(checkConstraintSchema).min(1).max(16),
      })
      .strict(),
    z
      .object({
        kind: z.literal('or'),
        children: z.array(checkConstraintSchema).min(1).max(16),
      })
      .strict(),
    z.object({ kind: z.literal('not'), child: checkConstraintSchema }).strict(),
  ]),
);

const checkIrSchema = z
  .object({
    id: checkIdSchema,
    name: nameSchema,
    constraint: checkConstraintSchema,
  })
  .strict();

const tableIrSchema = z
  .object({
    id: tableIdSchema,
    name: nameSchema,
    fields: z.array(fieldIrSchema).min(1),
    primaryKey: z.array(fieldIdSchema).min(1),
    indexes: z.array(indexIrSchema),
    checks: z.array(checkIrSchema),
  })
  .strict();

/**
 * Strict Zod schema for canonical SchemaIR.
 * Structural only — semantic validation (refs, defaults, caps) is in `validateSchemaIR`.
 */
export const schemaIrSchema: z.ZodType<SchemaIR> = z
  .object({
    id: SchemaId,
    version: semverSchema,
    tables: z.array(tableIrSchema).min(1),
  })
  .strict() as z.ZodType<SchemaIR>;

/** Type guard helper used by defaults/json validation. */
export function isPlainJsonValue(value: unknown): boolean {
  return isJsonValue(value);
}
