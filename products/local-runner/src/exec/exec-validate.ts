/**
 * Bounded JSON Schema validator for function input/output contracts.
 * Supports a small subset (type/properties/required/items/enum/const/minmax/minLength/maxLength/
 * additionalProperties). Remote `$ref` / `$dynamicRef` are rejected — never fetched.
 */

import { PlatformError, type JsonValue } from '@meitheal/contracts';

const MAX_NODES = 2_000;
const MAX_DEPTH = 32;

export interface SchemaValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

function isPlainObject(value: unknown): value is { readonly [key: string]: unknown } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rejectRemoteRefs(schema: unknown, path: string, counter: { n: number }): void {
  counter.n += 1;
  if (counter.n > MAX_NODES) {
    throw new PlatformError('VALIDATION_FAILED', 'JSON Schema exceeds node limit');
  }
  if (!isPlainObject(schema) && !Array.isArray(schema)) return;
  if (Array.isArray(schema)) {
    for (let i = 0; i < schema.length; i++) rejectRemoteRefs(schema[i], `${path}[${i}]`, counter);
    return;
  }
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$ref' || k === '$dynamicRef' || k === '$recursiveRef') {
      throw new PlatformError(
        'VALIDATION_FAILED',
        `Remote or pointer refs are not allowed (${path}.${k})`,
      );
    }
    rejectRemoteRefs(v, `${path}.${k}`, counter);
  }
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(value: unknown, expected: string): boolean {
  if (expected === 'integer') {
    return typeof value === 'number' && Number.isInteger(value);
  }
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeOf(value) === expected;
}

function validateNode(
  schema: unknown,
  value: unknown,
  path: string,
  depth: number,
  errors: string[],
): void {
  if (depth > MAX_DEPTH) {
    errors.push(`${path}: nesting too deep`);
    return;
  }
  if (!isPlainObject(schema)) {
    errors.push(`${path}: schema must be an object`);
    return;
  }

  if ('const' in schema) {
    try {
      if (JSON.stringify(schema['const']) !== JSON.stringify(value)) {
        errors.push(`${path}: const mismatch`);
      }
    } catch {
      errors.push(`${path}: const not comparable`);
    }
  }

  if (Array.isArray(schema['enum'])) {
    const ok = schema['enum'].some((item) => {
      try {
        return JSON.stringify(item) === JSON.stringify(value);
      } catch {
        return false;
      }
    });
    if (!ok) errors.push(`${path}: value not in enum`);
  }

  const typeField = schema['type'];
  if (typeof typeField === 'string') {
    if (!matchesType(value, typeField)) {
      errors.push(`${path}: expected type ${typeField}`);
      return;
    }
  } else if (Array.isArray(typeField)) {
    if (!typeField.some((t) => typeof t === 'string' && matchesType(value, t))) {
      errors.push(`${path}: expected one of types ${typeField.join('|')}`);
      return;
    }
  }

  if (typeof value === 'string') {
    if (typeof schema['minLength'] === 'number' && value.length < schema['minLength']) {
      errors.push(`${path}: string shorter than minLength`);
    }
    if (typeof schema['maxLength'] === 'number' && value.length > schema['maxLength']) {
      errors.push(`${path}: string longer than maxLength`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema['minimum'] === 'number' && value < schema['minimum']) {
      errors.push(`${path}: below minimum`);
    }
    if (typeof schema['maximum'] === 'number' && value > schema['maximum']) {
      errors.push(`${path}: above maximum`);
    }
  }

  if (Array.isArray(value) && 'items' in schema) {
    for (let i = 0; i < value.length; i++) {
      validateNode(schema['items'], value[i], `${path}[${i}]`, depth + 1, errors);
    }
  }

  if (isPlainObject(value) && isPlainObject(schema['properties'])) {
    const required = Array.isArray(schema['required'])
      ? schema['required'].filter((r): r is string => typeof r === 'string')
      : [];
    for (const key of required) {
      if (!(key in value)) errors.push(`${path}.${key}: required`);
    }
    const additional = schema['additionalProperties'];
    for (const [key, child] of Object.entries(value)) {
      const propSchema = schema['properties'][key];
      if (propSchema !== undefined) {
        validateNode(propSchema, child, `${path}.${key}`, depth + 1, errors);
      } else if (additional === false) {
        errors.push(`${path}.${key}: additional property not allowed`);
      } else if (isPlainObject(additional)) {
        validateNode(additional, child, `${path}.${key}`, depth + 1, errors);
      }
    }
  }

  if (Array.isArray(schema['anyOf'])) {
    const branchErrors: string[] = [];
    let matched = false;
    for (const branch of schema['anyOf']) {
      const local: string[] = [];
      validateNode(branch, value, path, depth + 1, local);
      if (local.length === 0) {
        matched = true;
        break;
      }
      branchErrors.push(...local);
    }
    if (!matched) {
      errors.push(`${path}: anyOf matched no branch`);
      errors.push(...branchErrors.slice(0, 5));
    }
  }
}

/** Validate `value` against a manifest JSON Schema object. */
export function validateAgainstJsonSchema(
  schema: { readonly [key: string]: JsonValue },
  value: unknown,
): SchemaValidationResult {
  try {
    rejectRemoteRefs(schema, '$', { n: 0 });
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : 'invalid schema'],
    };
  }
  const errors: string[] = [];
  validateNode(schema, value, '$', 0, errors);
  return { ok: errors.length === 0, errors: errors.slice(0, 20) };
}

export function assertValidInput(
  schema: { readonly [key: string]: JsonValue },
  value: unknown,
  correlationId?: string,
): asserts value is JsonValue {
  const result = validateAgainstJsonSchema(schema, value);
  if (!result.ok) {
    throw new PlatformError('VALIDATION_FAILED', 'Function input failed schema validation', {
      correlationId,
      details: { errors: result.errors },
    });
  }
}

/** Invalid child output becomes INTERNAL — never leak raw validator detail to callers. */
export function assertValidOutput(
  schema: { readonly [key: string]: JsonValue },
  value: unknown,
  correlationId?: string,
): asserts value is JsonValue {
  const result = validateAgainstJsonSchema(schema, value);
  if (!result.ok) {
    throw new PlatformError('INTERNAL', 'Function returned invalid output', {
      correlationId,
      details: { reason: 'output_schema' },
    });
  }
}
