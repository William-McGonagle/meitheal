import { digestJson, type Digest } from '@meitheal/contracts';
import { canonicalizeAdapter } from './canonicalize.js';
import type { AdapterIR } from './types.js';

/**
 * Content digest of an AdapterIR: `sha256:` over canonical JSON.
 * Equal semantic adapters always yield the same digest.
 */
export async function adapterDigest(adapter: AdapterIR): Promise<Digest> {
  const canonical = canonicalizeAdapter(adapter);
  return digestJson(canonical);
}
