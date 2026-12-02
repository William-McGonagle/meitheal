import {
  normalizeDecimal,
  wireBigintSchema,
  wireDateSchema,
  wireTimestampSchema,
} from '@meitheal/contracts';
import { MAX_TEXT_DEFAULT_LENGTH } from './limits.js';
import { isPlainJsonValue } from './ir-schema.js';
import type { DefaultValueIR, FieldTypeIR } from './ir-types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

/**
 * Validate that a default is compatible with the field type.
 * Returns an error message or undefined if valid.
 */
export function validateDefaultForType(type: FieldTypeIR, def: DefaultValueIR): string | undefined {
  if (def.kind === 'generated') {
    if (def.value === 'uuid') {
      if (type.kind !== 'uuid') return `generated default "uuid" is only valid on uuid fields`;
      return undefined;
    }
    if (def.value === 'now') {
      if (type.kind !== 'timestamp' && type.kind !== 'date') {
        return `generated default "now" is only valid on timestamp/date fields`;
      }
      return undefined;
    }
    return `unknown generated default`;
  }

  const value = def.value;

  switch (type.kind) {
    case 'uuid':
      if (typeof value !== 'string' || !UUID_RE.test(value)) {
        return `uuid default must be a UUID string`;
      }
      return undefined;
    case 'text':
      if (typeof value !== 'string') return `text default must be a string`;
      if (value.length > MAX_TEXT_DEFAULT_LENGTH) {
        return `text default exceeds ${MAX_TEXT_DEFAULT_LENGTH} characters`;
      }
      return undefined;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return `integer default must be an integer number`;
      }
      if (value < INT32_MIN || value > INT32_MAX) {
        return `integer default must fit in signed 32-bit range`;
      }
      return undefined;
    case 'bigint': {
      if (typeof value !== 'string') return `bigint default must be a wire bigint string`;
      const parsed = wireBigintSchema.safeParse(value);
      if (!parsed.success) return `bigint default is not a valid signed 64-bit integer string`;
      return undefined;
    }
    case 'decimal': {
      if (typeof value !== 'string') return `decimal default must be a canonical decimal string`;
      try {
        const normalized = normalizeDecimal(value);
        if (normalized !== value) {
          return `decimal default must be canonical (got "${value}", expected "${normalized}")`;
        }
        return validateDecimalPrecision(normalized, type.precision, type.scale);
      } catch {
        return `decimal default is not a valid decimal string`;
      }
    }
    case 'boolean':
      if (typeof value !== 'boolean') return `boolean default must be a boolean`;
      return undefined;
    case 'enum':
      if (typeof value !== 'string' || !type.values.includes(value)) {
        return `enum default must be one of the declared values`;
      }
      return undefined;
    case 'json':
      if (!isPlainJsonValue(value)) return `json default must be a JSON value`;
      if (typeof value === 'object') {
        return `json literal defaults must be primitives in IR (use string encoding for complex JSON)`;
      }
      return undefined;
    case 'timestamp':
      if (typeof value !== 'string') return `timestamp default must be a wire timestamp string`;
      if (!wireTimestampSchema.safeParse(value).success) {
        return `timestamp default must be UTC RFC 3339 with milliseconds`;
      }
      return undefined;
    case 'date':
      if (typeof value !== 'string') return `date default must be a YYYY-MM-DD string`;
      if (!wireDateSchema.safeParse(value).success)
        return `date default must be a real calendar date`;
      return undefined;
    default:
      return `unsupported field type`;
  }
}

export function validateDecimalPrecision(
  canonical: string,
  precision: number,
  scale: number,
): string | undefined {
  const negative = canonical.startsWith('-');
  const body = negative ? canonical.slice(1) : canonical;
  const [intPart = '0', fracPart = ''] = body.split('.');
  if (fracPart.length > scale) {
    return `decimal exceeds scale ${scale} (got ${fracPart.length} fractional digits)`;
  }
  const digits = body.replace('.', '').replace(/^0+/, '') || '0';
  if (digits === '0') return undefined;
  if (digits.length > precision) {
    return `decimal exceeds precision ${precision}`;
  }
  const intDigits = intPart === '0' ? 0 : intPart.length;
  if (intDigits > precision - scale) {
    return `decimal integer part exceeds precision-scale (${precision - scale})`;
  }
  return undefined;
}
