import { PlatformError } from '@meitheal/contracts';

/**
 * Escape a scalar into a parameter-free SQL literal for DDL defaults / CHECK values.
 * Rejects NUL and non-finite numbers. Strings use standard SQL quoting (`'` → `''`).
 * Booleans become integer 0/1 (SQLite affinity).
 */
export function escapeSqlLiteral(value: string | number | boolean): string {
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new PlatformError('VALIDATION_FAILED', 'SQL literal number must be finite');
    }
    if (Object.is(value, -0)) return '0';
    return String(value);
  }
  if (typeof value !== 'string') {
    throw new PlatformError('VALIDATION_FAILED', 'Unsupported SQL literal type');
  }
  if (value.includes('\0')) {
    throw new PlatformError('VALIDATION_FAILED', 'SQL literal must not contain NUL');
  }
  return `'${value.replaceAll("'", "''")}'`;
}
