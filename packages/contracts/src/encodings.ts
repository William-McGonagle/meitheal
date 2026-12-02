import { z } from 'zod';
import { PlatformError } from './errors.js';

/**
 * Wire encodings for values JSON cannot represent exactly. All are strings; the receiving schema
 * (not a type tag) says which encoding applies. Exact money MUST use decimal strings, never floats.
 */

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

// ---- bigint (signed 64-bit) -------------------------------------------------

export const wireBigintSchema = z
  .string()
  .regex(/^-?(0|[1-9]\d*)$/, 'must be a canonical integer string')
  .refine((s) => {
    // Zod runs refinements even when the regex check failed, so re-validate before BigInt().
    if (!/^-?(0|[1-9]\d*)$/.test(s) || s === '-0') return false;
    const n = BigInt(s);
    return n >= INT64_MIN && n <= INT64_MAX;
  }, 'must fit in signed 64-bit range')
  .brand<'WireBigint'>();
export type WireBigint = z.infer<typeof wireBigintSchema>;

export function encodeBigint(value: bigint): WireBigint {
  if (value < INT64_MIN || value > INT64_MAX) {
    throw new PlatformError('VALIDATION_FAILED', 'bigint outside signed 64-bit range');
  }
  return value.toString() as WireBigint;
}

export function decodeBigint(wire: string): bigint {
  return BigInt(wireBigintSchema.parse(wire));
}

// ---- decimal ----------------------------------------------------------------

/** Canonical decimal: optional '-', no leading zeros, no trailing fractional zeros, no exponent, no "-0". */
export const wireDecimalSchema = z
  .string()
  .max(512)
  .regex(/^-?(0|[1-9]\d*)(\.\d*[1-9])?$/, 'must be a canonical decimal string')
  .refine((s) => s !== '-0', 'negative zero is not canonical')
  .brand<'WireDecimal'>();
export type WireDecimal = z.infer<typeof wireDecimalSchema>;

const DECIMAL_INPUT = /^([+-])?(\d+)(?:\.(\d*))?$/;

/** Normalize a human decimal string ("007.500", "+1.0") to canonical form. Exponents and floats are rejected. */
export function normalizeDecimal(input: string): WireDecimal {
  const m = DECIMAL_INPUT.exec(input.trim());
  if (!m || input.length > 512)
    throw new PlatformError('VALIDATION_FAILED', 'Invalid decimal string');
  const negative = m[1] === '-';
  const intPart = (m[2] as string).replace(/^0+(?=\d)/, '');
  const frac = (m[3] ?? '').replace(/0+$/, '');
  const isZero = intPart === '0' && frac === '';
  const body = frac === '' ? intPart : `${intPart}.${frac}`;
  return (negative && !isZero ? `-${body}` : body) as WireDecimal;
}

// ---- timestamps and dates ---------------------------------------------------

export const wireTimestampSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'must be UTC RFC 3339 with milliseconds')
  .refine((s) => {
    const d = new Date(s);
    return !Number.isNaN(d.getTime()) && d.toISOString() === s;
  }, 'must be a real instant')
  .brand<'WireTimestamp'>();
export type WireTimestamp = z.infer<typeof wireTimestampSchema>;

export function encodeTimestamp(date: Date): WireTimestamp {
  const time = date.getTime();
  const year = date.getUTCFullYear();
  if (Number.isNaN(time) || year < 0 || year > 9999) {
    throw new PlatformError('VALIDATION_FAILED', 'Timestamp outside representable range');
  }
  return date.toISOString() as WireTimestamp;
}

export function decodeTimestamp(wire: string): Date {
  return new Date(wireTimestampSchema.parse(wire));
}

export const wireDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
  }, 'must be a real calendar date')
  .brand<'WireDate'>();
export type WireDate = z.infer<typeof wireDateSchema>;
