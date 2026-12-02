import { z } from 'zod';
import { PlatformError } from './errors.js';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export const MAX_JSON_DEPTH = 64;

function reject(message: string): never {
  throw new PlatformError('VALIDATION_FAILED', message);
}

function wellFormed(s: string): boolean {
  const fn = (s as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof fn === 'function') return fn.call(s);
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
}

/**
 * Canonical JSON serialization (RFC 8785 style): keys sorted by UTF-16 code unit, no whitespace,
 * ECMAScript number formatting. Rejects values with no canonical form: undefined, functions, symbols,
 * bigint, NaN/Infinity, unsafe integers, lone surrogates, cycles, non-plain objects and excessive depth.
 * Exact integers beyond 2^53-1 and decimals must use their string wire encodings.
 */
export function canonicalize(value: unknown): string {
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): string => {
    if (depth > MAX_JSON_DEPTH) reject('JSON nesting too deep');
    if (v === null) return 'null';
    switch (typeof v) {
      case 'boolean':
        return v ? 'true' : 'false';
      case 'string':
        if (!wellFormed(v)) reject('String contains lone surrogate');
        return JSON.stringify(v);
      case 'number':
        if (!Number.isFinite(v)) reject('Non-finite number has no JSON form');
        if (Number.isInteger(v) && !Number.isSafeInteger(v)) {
          reject('Unsafe integer; use the string bigint/decimal wire encoding');
        }
        return JSON.stringify(v);
      case 'object': {
        if (seen.has(v)) reject('Cyclic structure');
        seen.add(v);
        try {
          if (Array.isArray(v)) return `[${v.map((item) => walk(item, depth + 1)).join(',')}]`;
          const proto = Object.getPrototypeOf(v) as unknown;
          if (proto !== Object.prototype && proto !== null)
            reject('Only plain objects are allowed');
          const keys = Object.keys(v).sort();
          const parts: string[] = [];
          for (const key of keys) {
            if (!wellFormed(key)) reject('Key contains lone surrogate');
            const child = (v as Record<string, unknown>)[key];
            if (child === undefined) reject(`Undefined value at key "${key}"`);
            parts.push(`${JSON.stringify(key)}:${walk(child, depth + 1)}`);
          }
          return `{${parts.join(',')}}`;
        } finally {
          seen.delete(v);
        }
      }
      default:
        return reject(`Unsupported type: ${typeof v}`);
    }
  };
  return walk(value, 0);
}

/** Bounded structural check that a value is JSON-serializable. Iterative, so hostile depth cannot overflow the stack. */
export function isJsonValue(value: unknown): value is JsonValue {
  const stack: Array<[unknown, number]> = [[value, 0]];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const [v, depth] = stack.pop() as [unknown, number];
    if (depth > MAX_JSON_DEPTH) return false;
    if (v === null || typeof v === 'boolean') continue;
    if (typeof v === 'string') {
      if (!wellFormed(v)) return false;
      continue;
    }
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))) return false;
      continue;
    }
    if (typeof v !== 'object') return false;
    if (seen.has(v)) return false;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const item of v) stack.push([item, depth + 1]);
      continue;
    }
    const proto = Object.getPrototypeOf(v) as unknown;
    if (proto !== Object.prototype && proto !== null) return false;
    for (const key of Object.keys(v)) {
      if (!wellFormed(key)) return false;
      stack.push([(v as Record<string, unknown>)[key], depth + 1]);
    }
  }
  return true;
}

export const jsonValueSchema = z.custom<JsonValue>(isJsonValue, 'must be a JSON value');
