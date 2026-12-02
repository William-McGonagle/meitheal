import {
  isSafePlainText,
  MAX_CHILDREN_PER_NODE,
  MAX_STRING_LENGTH,
  MAX_TREE_DEPTH,
} from '@meitheal/ui-protocol';
import { authoringError } from './errors.js';

/** Keys that must never appear on props / JSON bags (prototype pollution). */
export const POLLUTION_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);

const HTMLISH =
  /<\s*\/?\s*(script|iframe|object|embed|link|meta|style|img|svg|math|form|input|button|a)\b/i;

/** True if a string looks like markup / script smuggling rather than plain text. */
export function looksLikeMarkup(value: string): boolean {
  if (HTMLISH.test(value)) return true;
  if (/javascript\s*:/i.test(value)) return true;
  if (/on[a-z]+\s*=/i.test(value)) return true;
  return false;
}

/**
 * Validate plain-text authoring strings: protocol safety + reject HTML-ish content.
 * Empty strings are rejected when `required` is true (default).
 */
export function assertSafeText(
  value: unknown,
  field: string,
  options: { readonly required?: boolean; readonly max?: number } = {},
): string {
  const max = options.max ?? MAX_STRING_LENGTH;
  const required = options.required !== false;
  if (typeof value !== 'string') {
    throw authoringError(`${field} must be a string`);
  }
  if (required && value.length === 0) {
    throw authoringError(`${field} must be non-empty`);
  }
  if (value.length > max) {
    throw authoringError(`${field} exceeds max length ${max}`);
  }
  if (value.length > 0 && !isSafePlainText(value, max)) {
    throw authoringError(`${field} contains unsafe control characters`);
  }
  if (value.length > 0 && looksLikeMarkup(value)) {
    throw authoringError(`${field} must not contain HTML or script markup`);
  }
  return value;
}

export function assertSafeOptionalText(
  value: unknown,
  field: string,
  options: { readonly max?: number } = {},
): string | undefined {
  if (value === undefined) return undefined;
  return assertSafeText(
    value,
    field,
    options.max !== undefined ? { required: false, max: options.max } : { required: false },
  );
}

/** Reject pollution keys on a plain object. */
export function assertNoPollution(record: Record<string, unknown>, where: string): void {
  for (const key of Object.keys(record)) {
    if (POLLUTION_KEYS.has(key)) {
      throw authoringError(`${where}: forbidden key "${key}"`);
    }
  }
}

/** Reject unknown keys relative to an allowlist. */
export function assertOnlyKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  where: string,
): void {
  assertNoPollution(record, where);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw authoringError(`${where}: unknown prop "${key}"`);
    }
  }
}

export function assertChildrenBound(children: readonly unknown[] | undefined, where: string): void {
  if (children === undefined) return;
  if (children.length > MAX_CHILDREN_PER_NODE) {
    throw authoringError(
      `${where}: children exceed MAX_CHILDREN_PER_NODE (${MAX_CHILDREN_PER_NODE})`,
    );
  }
}

export { MAX_CHILDREN_PER_NODE, MAX_STRING_LENGTH, MAX_TREE_DEPTH };
