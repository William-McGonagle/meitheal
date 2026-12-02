import { digestJson, type Digest } from '@meitheal/contracts';

/**
 * Deterministic digest of a query AST fragment (or whole query) via canonical JSON + sha256.
 * Equal structures always produce equal digests.
 */
export async function queryDigest(value: unknown): Promise<Digest> {
  return digestJson(value);
}
