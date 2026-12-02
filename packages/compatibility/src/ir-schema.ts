import { z } from 'zod';
import {
  ADAPTER_IR_VERSION,
  MAX_ADAPTER_FIELDS_PER_TABLE,
  MAX_ADAPTER_TABLES,
  MAX_COALESCE_ARGS,
  MAX_MAP_CASES,
  MAX_STABLE_ID_LENGTH,
  STABLE_ID_PATTERN,
} from './limits.js';
import type { AdapterIR, FieldMapping, MappingCapabilities } from './types.js';
import { adapterScalarSchema } from './wire-value.js';

const stableId = z
  .string()
  .min(1)
  .max(MAX_STABLE_ID_LENGTH)
  .regex(STABLE_ID_PATTERN, 'must be a stable id');

const capabilitiesSchema: z.ZodType<MappingCapabilities> = z
  .object({
    readable: z.boolean(),
    writable: z.boolean(),
    filterable: z.boolean(),
    sortable: z.boolean(),
  })
  .strict();

const mapCaseSchema = z
  .object({
    from: adapterScalarSchema,
    to: adapterScalarSchema,
  })
  .strict();

const fieldMappingSchema: z.ZodType<FieldMapping> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('field'),
        physicalFieldId: stableId,
      })
      .strict(),
    z
      .object({
        kind: z.literal('cast'),
        physicalFieldId: stableId,
        from: z.string().min(1).max(64),
        to: z.string().min(1).max(64),
      })
      .strict(),
    z
      .object({
        kind: z.literal('constant'),
        value: adapterScalarSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal('map'),
        physicalFieldId: stableId,
        cases: z.array(mapCaseSchema).min(1).max(MAX_MAP_CASES),
        default: adapterScalarSchema.optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('default'),
        physicalFieldId: stableId,
        value: adapterScalarSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal('coalesce'),
        physicalFieldIds: z.array(stableId).min(2).max(MAX_COALESCE_ARGS),
      })
      .strict(),
  ]),
) as z.ZodType<FieldMapping>;

const adapterFieldEntrySchema = z
  .object({
    consumerFieldId: stableId,
    mapping: fieldMappingSchema,
    capabilities: capabilitiesSchema,
  })
  .strict();

const adapterTableEntrySchema = z
  .object({
    consumerTableId: stableId,
    physicalTableId: stableId,
    fields: z.array(adapterFieldEntrySchema).max(MAX_ADAPTER_FIELDS_PER_TABLE),
  })
  .strict();

const schemaRefSchema = z
  .object({
    id: z.string().min(1).max(256),
    version: z.string().min(1).max(64),
    digest: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();

/**
 * Zod schema for AdapterIR. Structural only — semantic validation against
 * consumer/physical SchemaIR is in `validateAdapterIR`.
 */
export const adapterIrSchema: z.ZodType<AdapterIR> = z
  .object({
    irVersion: z.literal(ADAPTER_IR_VERSION),
    consumerSchema: schemaRefSchema,
    physicalSchema: schemaRefSchema,
    tables: z.array(adapterTableEntrySchema).max(MAX_ADAPTER_TABLES),
  })
  .strict() as z.ZodType<AdapterIR>;

export const explicitFieldMappingSchema = z
  .object({
    consumerTableId: stableId,
    consumerFieldId: stableId,
    mapping: fieldMappingSchema,
  })
  .strict();

export const explicitMappingsSchema = z
  .object({
    fields: z
      .array(explicitFieldMappingSchema)
      .max(MAX_ADAPTER_TABLES * MAX_ADAPTER_FIELDS_PER_TABLE),
  })
  .strict();

export { fieldMappingSchema, capabilitiesSchema };
