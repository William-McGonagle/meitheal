import { isJsonValue, type JsonValue } from '@meitheal/contracts';
import { z } from 'zod';
import { MAX_ACTION_ARGS_BYTES, MAX_ACTION_ID_LENGTH, MAX_JSON_DEPTH } from './limits.js';

/** Action identifiers are lowercase dotted/slashed slugs — never code. */
export const ACTION_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}(\.[a-z][a-z0-9_-]{0,63}){0,7}$/;

export const actionIdSchema = z
  .string()
  .min(1)
  .max(MAX_ACTION_ID_LENGTH)
  .regex(ACTION_ID_PATTERN, 'must be a lowercase action id');

export type ActionId = z.infer<typeof actionIdSchema>;

function jsonDepthOk(value: unknown, maxDepth: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 0]];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    const [v, depth] = frame;
    if (depth > maxDepth) return false;
    if (v === null || typeof v === 'boolean' || typeof v === 'string' || typeof v === 'number') {
      continue;
    }
    if (typeof v !== 'object') return false;
    if (seen.has(v)) return false;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const item of v) stack.push([item, depth + 1]);
      continue;
    }
    for (const key of Object.keys(v)) {
      stack.push([(v as Record<string, unknown>)[key], depth + 1]);
    }
  }
  return true;
}

/** Bounded JSON value for action args / form fields. */
export function isBoundedJsonValue(value: unknown): value is JsonValue {
  if (!isJsonValue(value)) return false;
  return jsonDepthOk(value, MAX_JSON_DEPTH);
}

export const boundedJsonValueSchema = z.custom<JsonValue>(
  isBoundedJsonValue,
  'must be a bounded JSON value',
);

/**
 * Named action reference on a node. Never a function, never an event-handler string.
 * Example: `{ action: 'save', args: { id: 'x' } }`
 */
export const actionRefSchema = z
  .object({
    action: actionIdSchema,
    args: boundedJsonValueSchema.optional(),
  })
  .strict();

export type ActionRef = z.infer<typeof actionRefSchema>;

/** UTF-8 byte length of canonical JSON for args (approximate via TextEncoder). */
export function measureActionArgsBytes(args: unknown): number {
  if (args === undefined) return 0;
  try {
    return new TextEncoder().encode(JSON.stringify(args)).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function actionArgsWithinLimit(args: unknown): boolean {
  return measureActionArgsBytes(args) <= MAX_ACTION_ARGS_BYTES;
}
