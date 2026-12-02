import {
  normalizeDecimal,
  wireBigintSchema,
  wireDateSchema,
  wireTimestampSchema,
  type JsonValue,
} from '@meitheal/contracts';
import { z } from 'zod';
import { validateDecimalPrecision } from './defaults-validate.js';
import type { FieldIR, FieldTypeIR, SchemaIR, TableIR } from './ir-types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

function fieldWireSchema(type: FieldTypeIR): z.ZodType {
  switch (type.kind) {
    case 'uuid':
      return z.string().regex(UUID_RE, 'must be a UUID');
    case 'text':
      return z.string();
    case 'integer':
      return z
        .number()
        .int()
        .refine((n) => n >= INT32_MIN && n <= INT32_MAX, 'must fit in signed 32-bit range');
    case 'bigint':
      return wireBigintSchema;
    case 'decimal': {
      const { precision, scale } = type;
      return z.string().superRefine((s, ctx) => {
        try {
          const normalized = normalizeDecimal(s);
          if (normalized !== s) {
            ctx.addIssue({
              code: 'custom',
              message: `must be canonical decimal (expected "${normalized}")`,
            });
            return;
          }
          const err = validateDecimalPrecision(normalized, precision, scale);
          if (err) ctx.addIssue({ code: 'custom', message: err });
        } catch {
          ctx.addIssue({ code: 'custom', message: 'must be a valid decimal string' });
        }
      });
    }
    case 'boolean':
      return z.boolean();
    case 'enum':
      return z.enum(type.values as [string, ...string[]]);
    case 'json':
      return z.custom<JsonValue>((v) => {
        // Mirror contracts isJsonValue lightly via JSON round-trip bounds
        try {
          JSON.stringify(v);
          return v !== undefined && typeof v !== 'function' && typeof v !== 'symbol';
        } catch {
          return false;
        }
      }, 'must be a JSON value');
    case 'timestamp':
      return wireTimestampSchema;
    case 'date':
      return wireDateSchema;
  }
}

function fieldZod(field: FieldIR, mode: 'record' | 'create' | 'patch'): z.ZodType {
  let base = fieldWireSchema(field.type);

  if (mode === 'patch') {
    // patch: all fields optional; null allowed only if nullable
    if (field.nullable) {
      return base.nullable().optional();
    }
    return base.optional();
  }

  if (field.nullable) {
    base = base.nullable();
  }

  if (mode === 'create') {
    // create: optional when default present or nullable
    if (field.default !== undefined || field.nullable) {
      return base.optional();
    }
    return base;
  }

  // record: full row as stored/returned
  return base;
}

export interface TableValidators {
  readonly record: z.ZodType;
  readonly create: z.ZodType;
  readonly patch: z.ZodType;
}

export interface SchemaValidators {
  readonly tables: Readonly<Record<string, TableValidators>>;
}

function tableValidators(table: TableIR): TableValidators {
  const recordShape: Record<string, z.ZodType> = {};
  const createShape: Record<string, z.ZodType> = {};
  const patchShape: Record<string, z.ZodType> = {};

  for (const field of table.fields) {
    recordShape[field.name] = fieldZod(field, 'record');
    createShape[field.name] = fieldZod(field, 'create');
    patchShape[field.name] = fieldZod(field, 'patch');
  }

  return {
    record: z.object(recordShape).strict(),
    create: z.object(createShape).strict(),
    patch: z.object(patchShape).strict(),
  };
}

/**
 * Build Zod validators for each table: full record, create-input, and patch-input.
 * Decimal/bigint use contracts wire string encodings; timestamps are RFC3339 UTC with ms.
 */
export function createRecordValidators(ir: SchemaIR): SchemaValidators {
  const tables: Record<string, TableValidators> = {};
  for (const table of ir.tables) {
    tables[table.name] = tableValidators(table);
  }
  return { tables };
}
