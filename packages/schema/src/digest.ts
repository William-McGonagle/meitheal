import { digestJson, type Digest } from '@meitheal/contracts';
import type { SchemaIR } from './ir-types.js';

/**
 * Content digest of a SchemaIR: `sha256:` over canonical JSON (RFC 8785-style key order).
 * Equal semantic IR always yields the same digest; any semantic change changes the digest.
 */
export async function schemaDigest(ir: SchemaIR): Promise<Digest> {
  return digestJson(ir);
}
