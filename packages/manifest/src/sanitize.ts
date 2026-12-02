import { ManifestAuthoringError } from './errors.js';
import { TS_IDENT_PATTERN } from './limits.js';

/**
 * Sanitize a name into a safe TypeScript identifier.
 * Never interpolate raw user strings into generated TS — always sanitize or quote.
 * Returns null when the name cannot be made safe (caller should reject).
 */
export function sanitizeIdentifier(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 128) return null;
  // Reject control chars, quotes, comment terminators, template injection markers.
  // eslint-disable-next-line no-control-regex -- intentional hostile-input rejection
  if (/[\0-\x1f\x7f"'`\\]|\$\{|\*\//.test(raw)) return null;
  let s = raw.replace(/[^A-Za-z0-9_]/g, '_');
  if (/^[0-9]/.test(s)) s = `_${s}`;
  if (!TS_IDENT_PATTERN.test(s)) return null;
  // Reserved words — prefix
  if (TS_RESERVED.has(s)) s = `_${s}`;
  return s;
}

/** Emit a TypeScript string literal with JSON escaping (safe in generated source). */
export function tsStringLiteral(value: string): string {
  return JSON.stringify(value);
}

const TS_RESERVED = new Set([
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'null',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'as',
  'implements',
  'interface',
  'let',
  'package',
  'private',
  'protected',
  'public',
  'static',
  'yield',
  'any',
  'boolean',
  'constructor',
  'declare',
  'get',
  'module',
  'require',
  'number',
  'set',
  'string',
  'symbol',
  'type',
  'from',
  'of',
  'namespace',
  'async',
  'await',
  'keyof',
  'readonly',
  'unique',
  'infer',
  'never',
  'unknown',
]);

export function requireSafeIdent(raw: string, path: string): string {
  const s = sanitizeIdentifier(raw);
  if (s === null) {
    throw new ManifestAuthoringError(
      `identifier-unsafe name ${JSON.stringify(raw)} cannot be used in generated TypeScript`,
      path,
    );
  }
  return s;
}
