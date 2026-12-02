import {
  PlatformError,
  canonicalize,
  encodeBigint,
  decodeBigint,
  encodeTimestamp,
  normalizeDecimal,
  wireBigintSchema,
  wireDateSchema,
  wireDecimalSchema,
  wireTimestampSchema,
  type JsonValue,
} from '@meitheal/contracts';

/**
 * Minimal portable type descriptors for SQLite storage. Structurally simple so a future
 * `@meitheal/schema` mapping can project onto these without this package depending on schema.
 */
export type ValueType =
  | { type: 'uuid'; nullable?: boolean }
  | { type: 'text'; maxLength?: number; nullable?: boolean }
  | { type: 'integer'; nullable?: boolean }
  | { type: 'bigint'; nullable?: boolean }
  | { type: 'decimal'; precision: number; scale: number; nullable?: boolean }
  | { type: 'enum'; values: readonly string[]; nullable?: boolean }
  | { type: 'json'; nullable?: boolean }
  | { type: 'timestamp'; nullable?: boolean }
  | { type: 'date'; nullable?: boolean }
  | { type: 'boolean'; nullable?: boolean };

/** Values accepted by node:sqlite bind parameters after encoding. */
export type SqliteBindValue = null | number | bigint | string | Uint8Array;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fail(message: string, details?: Record<string, unknown>): never {
  throw new PlatformError('VALIDATION_FAILED', message, { details });
}

function isNullable(t: ValueType): boolean {
  return t.nullable === true;
}

/**
 * Exact comparable form for decimal(precision, scale).
 *
 * Storage of the column itself is canonical TEXT (never REAL). Lexicographic order on
 * canonical decimal text is NOT numeric order (e.g. "9" > "10", "-2" > "-10").
 *
 * This sort key is: `'0'|'1'` (negative | non-negative) + zero-padded absolute scaled
 * integer with exactly `precision` digits. Lexicographic order then matches numeric order,
 * including negatives. When precision ≤ 18 the scaled integer also fits in signed int64
 * for optional INTEGER secondary indexes.
 *
 * SQL DECIMAL semantics: at most `precision - scale` digits before the decimal point and
 * at most `scale` fractional digits.
 */
export function decimalSortKey(canonical: string, precision: number, scale: number): string {
  assertDecimalParams(precision, scale);
  const parsed = wireDecimalSchema.parse(canonical);
  const negative = parsed.startsWith('-');
  const body = negative ? parsed.slice(1) : parsed;
  const dot = body.indexOf('.');
  const intRaw = dot === -1 ? body : body.slice(0, dot);
  const fracRaw = dot === -1 ? '' : body.slice(dot + 1);
  if (fracRaw.length > scale) {
    fail('decimal has too many fractional digits', { scale, got: fracRaw.length });
  }
  const maxIntDigits = precision - scale;
  if (intRaw !== '0' && intRaw.length > maxIntDigits) {
    fail('decimal exceeds precision/scale', { precision, scale, intDigits: intRaw.length });
  }
  // Significant digits (excluding leading zeros in the integer part / trailing frac zeros already stripped by canonicalize).
  const sigInt = intRaw === '0' ? 0 : intRaw.length;
  const sigFrac = fracRaw.length;
  if (sigInt + sigFrac > precision) {
    fail('decimal exceeds precision', { precision, significant: sigInt + sigFrac });
  }
  const fracPadded = (fracRaw + '0'.repeat(scale)).slice(0, scale);
  const combined = `${intRaw}${fracPadded}`.replace(/^0+(?=\d)/, '');
  const absScaled = combined === '' ? '0' : combined;
  if (absScaled.length > precision) {
    fail('decimal exceeds precision', { precision, digits: absScaled.length });
  }
  const abs = BigInt(absScaled);
  const isNegZero = abs === 0n;
  if (negative && !isNegZero) {
    // Ten's complement so larger magnitudes sort first among negatives.
    const max = 10n ** BigInt(precision) - 1n;
    return `0${(max - abs).toString().padStart(precision, '0')}`;
  }
  return `1${abs.toString().padStart(precision, '0')}`;
}

function assertDecimalParams(precision: number, scale: number): void {
  if (
    !Number.isInteger(precision) ||
    !Number.isInteger(scale) ||
    precision < 1 ||
    precision > 38 ||
    scale < 0 ||
    scale > precision
  ) {
    fail('invalid decimal precision/scale', { precision, scale });
  }
}

/** Validate and return canonical decimal string for the given precision/scale. */
export function encodeDecimal(value: string | number, precision: number, scale: number): string {
  assertDecimalParams(precision, scale);
  if (typeof value === 'number') {
    fail('decimal must be a string (never a float)');
  }
  const canonical = normalizeDecimal(value);
  // Validate fraction digits and precision via sort key construction.
  decimalSortKey(canonical, precision, scale);
  return canonical;
}

/**
 * Sum two canonical decimals exactly using integer scaled arithmetic (no binary float).
 * Result is re-validated against precision/scale.
 */
function scaledInteger(canonical: string, precision: number, scale: number): bigint {
  const key = decimalSortKey(canonical, precision, scale);
  const digits = key.slice(1);
  if (key.startsWith('0')) {
    const max = 10n ** BigInt(precision) - 1n;
    return -(max - BigInt(digits));
  }
  return BigInt(digits);
}

export function addDecimals(a: string, b: string, precision: number, scale: number): string {
  assertDecimalParams(precision, scale);
  const sum =
    scaledInteger(normalizeDecimal(a), precision, scale) +
    scaledInteger(normalizeDecimal(b), precision, scale);
  const neg = sum < 0n;
  const abs = neg ? -sum : sum;
  const digits = abs.toString().padStart(scale + 1, '0');
  const intPart = digits.slice(0, digits.length - scale) || '0';
  const frac = scale === 0 ? '' : digits.slice(-scale);
  const raw = scale === 0 ? intPart : `${intPart}.${frac}`;
  return encodeDecimal(neg && abs !== 0n ? `-${raw}` : raw, precision, scale);
}

export function sqliteColumnType(type: ValueType): string {
  switch (type.type) {
    case 'integer':
    case 'bigint':
    case 'boolean':
      return 'INTEGER';
    case 'uuid':
    case 'text':
    case 'decimal':
    case 'enum':
    case 'json':
    case 'timestamp':
    case 'date':
      return 'TEXT';
    default: {
      const _exhaustive: never = type;
      return _exhaustive;
    }
  }
}

/**
 * CHECK fragments built only from validated numeric params / literal enum values.
 * Pass `columnSql` as an already-quoted identifier (from `quoteIdentifier`); default `value`
 * is for unit tests of the fragment shapes.
 */
export function columnConstraintFragments(type: ValueType, columnSql = 'value'): string[] {
  const frags: string[] = [];
  const col = columnSql;
  switch (type.type) {
    case 'uuid':
      frags.push(`CHECK (${col} GLOB '????????-????-????-????-????????????')`);
      break;
    case 'text':
      if (type.maxLength !== undefined) {
        if (!Number.isInteger(type.maxLength) || type.maxLength < 1 || type.maxLength > 1_000_000) {
          fail('invalid text maxLength');
        }
        frags.push(`CHECK (length(${col}) <= ${type.maxLength})`);
      }
      break;
    case 'boolean':
      frags.push(`CHECK (${col} IN (0, 1))`);
      break;
    case 'timestamp':
      frags.push(`CHECK (length(${col}) = 24)`);
      break;
    case 'date':
      frags.push(`CHECK (length(${col}) = 10)`);
      break;
    case 'decimal': {
      assertDecimalParams(type.precision, type.scale);
      // Reject REAL-looking exponents; length bound is a coarse guard.
      // `typeof(NULL)` is 'null', so a nullable column must let NULL through explicitly (a CHECK that
      // evaluates to false — unlike NULL/unknown — rejects the row).
      frags.push(
        isNullable(type)
          ? `CHECK (${col} IS NULL OR (typeof(${col}) = 'text' AND length(${col}) <= ${type.precision + 2}))`
          : `CHECK (typeof(${col}) = 'text' AND length(${col}) <= ${type.precision + 2})`,
      );
      break;
    }
    case 'enum': {
      if (type.values.length === 0) fail('enum requires at least one value');
      const lits = type.values.map((v) => {
        if (typeof v !== 'string' || v.length === 0 || v.length > 128 || v.includes('\0')) {
          fail('invalid enum value');
        }
        return `'${v.replaceAll("'", "''")}'`;
      });
      frags.push(`CHECK (${col} IN (${lits.join(', ')}))`);
      break;
    }
    case 'json':
      frags.push(`CHECK (json_valid(${col}))`);
      break;
    case 'integer':
    case 'bigint':
      break;
    default: {
      const _exhaustive: never = type;
      return _exhaustive;
    }
  }
  if (!isNullable(type)) {
    frags.push('NOT NULL');
  }
  return frags;
}

export function encodeValue(type: ValueType, value: unknown): SqliteBindValue {
  if (value === null || value === undefined) {
    if (value === undefined) fail('undefined is not a bindable value');
    if (!isNullable(type)) fail('null not allowed for non-nullable type');
    return null;
  }
  switch (type.type) {
    case 'uuid': {
      if (typeof value !== 'string' || !UUID_RE.test(value)) fail('invalid uuid');
      return value.toLowerCase();
    }
    case 'text': {
      if (typeof value !== 'string') fail('text requires a string');
      if (value.includes('\0')) fail('text must not contain NUL');
      if (type.maxLength !== undefined && value.length > type.maxLength) {
        fail('text exceeds maxLength');
      }
      return value;
    }
    case 'integer': {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        fail('integer must be a JS safe integer');
      }
      return value;
    }
    case 'bigint': {
      if (typeof value === 'bigint') return BigInt(encodeBigint(value));
      if (typeof value === 'string') return decodeBigint(value);
      fail('bigint requires bigint or wire decimal string');
      break;
    }
    case 'decimal':
      return encodeDecimal(value as string, type.precision, type.scale);
    case 'enum': {
      if (typeof value !== 'string' || !type.values.includes(value)) {
        fail('value not in enum set');
      }
      return value;
    }
    case 'json': {
      const text = typeof value === 'string' ? value : canonicalize(value);
      // Re-parse via canonicalize to ensure canonical form when given a string.
      if (typeof value === 'string') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(value) as unknown;
        } catch {
          fail('invalid json');
        }
        return canonicalize(parsed);
      }
      return text;
    }
    case 'timestamp': {
      if (value instanceof Date) return encodeTimestamp(value);
      if (typeof value === 'string') {
        // Offsets other than Z are rejected (not silently normalized from strings).
        if (/[+-]\d{2}:\d{2}$/.test(value) || value.endsWith('+00:00')) {
          fail('timestamp string must be UTC with Z suffix (offsets rejected)');
        }
        const parsed = wireTimestampSchema.safeParse(value);
        if (!parsed.success) fail('invalid timestamp');
        return parsed.data;
      }
      fail('timestamp requires Date or RFC3339 Z string');
      break;
    }
    case 'date': {
      if (typeof value !== 'string') fail('date requires YYYY-MM-DD string');
      const parsed = wireDateSchema.safeParse(value);
      if (!parsed.success) fail('invalid or non-existent calendar date');
      return parsed.data;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') fail('boolean requires boolean');
      return value ? 1 : 0;
    }
    default: {
      const _exhaustive: never = type;
      return _exhaustive;
    }
  }
}

export function decodeValue(type: ValueType, raw: unknown): unknown {
  if (raw === null || raw === undefined) {
    if (!isNullable(type)) fail('null not allowed for non-nullable type');
    return null;
  }
  switch (type.type) {
    case 'uuid': {
      if (typeof raw !== 'string' || !UUID_RE.test(raw)) fail('invalid uuid in database');
      return raw.toLowerCase();
    }
    case 'text': {
      if (typeof raw !== 'string') fail('expected text');
      return raw;
    }
    case 'integer': {
      if (typeof raw === 'bigint') {
        if (raw > BigInt(Number.MAX_SAFE_INTEGER) || raw < BigInt(Number.MIN_SAFE_INTEGER)) {
          fail('integer outside JS safe range');
        }
        return Number(raw);
      }
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) fail('expected integer');
      return raw;
    }
    case 'bigint': {
      if (typeof raw === 'bigint') return encodeBigint(raw);
      if (typeof raw === 'number' && Number.isSafeInteger(raw)) {
        return encodeBigint(BigInt(raw));
      }
      if (typeof raw === 'string') return encodeBigint(decodeBigint(raw));
      fail('expected int64');
      break;
    }
    case 'decimal': {
      if (typeof raw !== 'string') fail('expected decimal text');
      return encodeDecimal(raw, type.precision, type.scale);
    }
    case 'enum': {
      if (typeof raw !== 'string' || !type.values.includes(raw)) fail('invalid enum in database');
      return raw;
    }
    case 'json': {
      if (typeof raw !== 'string') fail('expected json text');
      const parsed = JSON.parse(raw) as JsonValue;
      // Round-trip through canonicalize for a stable wire form.
      return JSON.parse(canonicalize(parsed)) as JsonValue;
    }
    case 'timestamp': {
      if (typeof raw !== 'string') fail('expected timestamp text');
      const parsed = wireTimestampSchema.safeParse(raw);
      if (!parsed.success) fail('invalid timestamp in database');
      return parsed.data;
    }
    case 'date': {
      if (typeof raw !== 'string') fail('expected date text');
      const parsed = wireDateSchema.safeParse(raw);
      if (!parsed.success) fail('invalid date in database');
      return parsed.data;
    }
    case 'boolean': {
      if (raw !== 0 && raw !== 1 && raw !== 0n && raw !== 1n) fail('expected boolean 0/1');
      return raw === 1 || raw === 1n;
    }
    default: {
      const _exhaustive: never = type;
      return _exhaustive;
    }
  }
}

/** Re-export wire helpers used by tests and callers. */
export { encodeBigint, decodeBigint, wireBigintSchema, wireDecimalSchema, normalizeDecimal };
