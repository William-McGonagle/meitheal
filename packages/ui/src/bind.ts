import { authoringError } from './errors.js';

const FIELD_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/**
 * Form-field binding descriptor. Maps a protocol `name` to a state path
 * (default: the field name itself under the view state object / form bag).
 */
export interface FieldBinding {
  readonly name: string;
  /** Dot-separated path into view state; defaults to `name`. */
  readonly path: string;
}

/**
 * Bind a form control to a state field.
 * Example: `TextInput({ ...bind('email'), label: 'Email' })`
 */
export function bind(fieldName: string, path?: string): FieldBinding {
  if (!FIELD_NAME.test(fieldName)) {
    throw authoringError(`Invalid field name "${fieldName}"`);
  }
  const resolvedPath = path ?? fieldName;
  if (resolvedPath.length === 0 || resolvedPath.length > 256) {
    throw authoringError('bind path length out of bounds');
  }
  if (resolvedPath.includes('__proto__') || resolvedPath.includes('constructor')) {
    throw authoringError('bind path contains forbidden segment');
  }
  return { name: fieldName, path: resolvedPath };
}

/** Read a bound value from a state bag using a simple dotted path. */
export function readBoundValue(state: Record<string, unknown>, binding: FieldBinding): unknown {
  const parts = binding.path.split('.');
  let cur: unknown = state;
  for (const part of parts) {
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') {
      throw authoringError('bind path contains forbidden segment');
    }
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Immutably write a bound value into a state bag. */
export function writeBoundValue<S extends Record<string, unknown>>(
  state: S,
  binding: FieldBinding,
  value: unknown,
): S {
  const parts = binding.path.split('.');
  if (parts.length === 0) throw authoringError('empty bind path');

  const clone = (input: unknown, depth: number): unknown => {
    const key = parts[depth];
    if (key === undefined || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw authoringError('bind path contains forbidden segment');
    }
    if (depth === parts.length - 1) {
      if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
        return { ...(input as Record<string, unknown>), [key]: value };
      }
      return { [key]: value };
    }
    const child =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)[key]
        : undefined;
    const nextChild = clone(child ?? {}, depth + 1);
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
      return { ...(input as Record<string, unknown>), [key]: nextChild };
    }
    return { [key]: nextChild };
  };

  return clone(state, 0) as S;
}
