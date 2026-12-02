import { canonicalize, digestJson, type Digest, type JsonValue } from '@meitheal/contracts';
import { toJSONSchema, type ZodType } from 'zod';
import { ManifestAuthoringError } from './errors.js';
import { FORBIDDEN_KEYS, MAX_JSON_SCHEMA_DEPTH, MAX_JSON_SCHEMA_NODES } from './limits.js';

/**
 * Bounded JSON Schema subset recorded in manifests.
 * Produced via Zod 4 `toJSONSchema`, then validated for depth/size/forbidden keys.
 */
export type ManifestJsonSchema = { readonly [key: string]: JsonValue };

function countNodes(value: unknown, depth: number, counter: { n: number }): void {
  if (depth > MAX_JSON_SCHEMA_DEPTH) {
    throw new ManifestAuthoringError('JSON Schema nesting too deep', 'jsonSchema');
  }
  counter.n += 1;
  if (counter.n > MAX_JSON_SCHEMA_NODES) {
    throw new ManifestAuthoringError('JSON Schema exceeds node limit', 'jsonSchema');
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) countNodes(item, depth + 1, counter);
    return;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new ManifestAuthoringError(`forbidden key "${key}" in JSON Schema`, 'jsonSchema');
    }
    countNodes((value as Record<string, unknown>)[key], depth + 1, counter);
  }
}

function stripMeta(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema' || k === '$id') continue;
    out[k] = v;
  }
  return out;
}

/**
 * Convert a Zod schema to a bounded, JSON-serializable JSON Schema object.
 * Only the JSON-Schema-convertible Zod subset is supported; conversion failures
 * surface as {@link ManifestAuthoringError}.
 */
export function zodToJsonSchema(schema: ZodType, path: string): ManifestJsonSchema {
  let raw: unknown;
  try {
    raw = toJSONSchema(schema);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ManifestAuthoringError(`Zod schema is not JSON-Schema convertible: ${msg}`, path);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ManifestAuthoringError('toJSONSchema did not return an object', path);
  }
  const cleaned = stripMeta(raw as Record<string, unknown>);
  try {
    // Round-trip through canonicalize to prove JSON-safety and stable form.
    const canonical = canonicalize(cleaned);
    const parsed = JSON.parse(canonical) as ManifestJsonSchema;
    countNodes(parsed, 0, { n: 0 });
    return parsed;
  } catch (err) {
    if (err instanceof ManifestAuthoringError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new ManifestAuthoringError(`JSON Schema is not canonicalizable: ${msg}`, path);
  }
}

export async function jsonSchemaDigest(schema: ManifestJsonSchema): Promise<Digest> {
  return digestJson(schema);
}
