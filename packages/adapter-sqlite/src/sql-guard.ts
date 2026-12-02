import { PlatformError } from '@meitheal/contracts';

const DEFAULT_MAX_SQL_LENGTH = 100_000;
const MAX_IDENTIFIER_LENGTH = 64;
/** Unquoted identifier grammar: letter/underscore start, then word chars; no NUL. */
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Leading verbs that must never pass the parameterized gateway (cross-DB / privilege). */
const FORBIDDEN_LEADING = /^(ATTACH|DETACH)\b/i;

/**
 * Strip SQL string literals and comments so structural checks (semicolons, keywords) see code only.
 */
export function stripSqlLiteralsAndComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    if (c === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (c === "'") {
      i++;
      out += "''";
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (c === '"') {
      i++;
      out += '""';
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

export function assertSingleParameterizedStatement(
  sql: string,
  maxLength: number = DEFAULT_MAX_SQL_LENGTH,
): void {
  if (typeof sql !== 'string' || sql.length === 0) {
    throw new PlatformError('INVALID_REQUEST', 'SQL must be a non-empty string');
  }
  if (sql.length > maxLength) {
    throw new PlatformError('INVALID_REQUEST', 'SQL exceeds maximum statement length', {
      details: { maxLength },
    });
  }
  if (sql.includes('\0')) {
    throw new PlatformError('INVALID_REQUEST', 'SQL must not contain NUL');
  }
  const stripped = stripSqlLiteralsAndComments(sql);
  const parts = stripped
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    throw new PlatformError('INVALID_REQUEST', 'SQL must contain a statement');
  }
  if (parts.length > 1) {
    throw new PlatformError('INVALID_REQUEST', 'Multiple SQL statements are not allowed');
  }
  const leading = parts[0]!;
  if (FORBIDDEN_LEADING.test(leading)) {
    throw new PlatformError(
      'INVALID_REQUEST',
      'Statement kind is not allowed through the parameterized SQL gateway',
      { details: { reason: 'forbidden-statement' } },
    );
  }
  // ATTACH may appear mid-statement in exotic forms; reject the keyword anywhere in code.
  if (/\bATTACH\b/i.test(stripped) || /\bDETACH\b/i.test(stripped)) {
    throw new PlatformError(
      'INVALID_REQUEST',
      'ATTACH/DETACH are not allowed (same-database transactions only)',
      { details: { reason: 'attach-forbidden' } },
    );
  }
}

export function assertBindParams(
  params: readonly unknown[],
): asserts params is readonly (null | number | bigint | string | Uint8Array | Buffer)[] {
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p === undefined) {
      throw new PlatformError('INVALID_REQUEST', 'Bind parameters must not contain undefined', {
        details: { index: i },
      });
    }
    if (
      p !== null &&
      typeof p !== 'number' &&
      typeof p !== 'bigint' &&
      typeof p !== 'string' &&
      !(p instanceof Uint8Array)
    ) {
      throw new PlatformError('INVALID_REQUEST', 'Unsupported bind parameter type', {
        details: { index: i, typeof: typeof p },
      });
    }
  }
}

/**
 * Quote a SQL identifier with a strict allow-list grammar.
 * SQL keywords and characters that require quoting are accepted only when they match the
 * grammar after validation — keywords like `select` become `"select"`.
 */
export function quoteIdentifier(name: string): string {
  if (typeof name !== 'string' || name.length === 0) {
    throw new PlatformError('INVALID_REQUEST', 'Identifier must be non-empty');
  }
  if (name.length > MAX_IDENTIFIER_LENGTH) {
    throw new PlatformError('INVALID_REQUEST', 'Identifier exceeds maximum length', {
      details: { maxLength: MAX_IDENTIFIER_LENGTH },
    });
  }
  if (name.includes('\0')) {
    throw new PlatformError('INVALID_REQUEST', 'Identifier must not contain NUL');
  }
  if (!IDENT_RE.test(name)) {
    throw new PlatformError('INVALID_REQUEST', 'Identifier must match [A-Za-z_][A-Za-z0-9_]*');
  }
  return `"${name.replaceAll('"', '""')}"`;
}

export { DEFAULT_MAX_SQL_LENGTH };
