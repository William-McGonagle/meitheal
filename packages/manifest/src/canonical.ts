import { canonicalize, digestJson, type Digest, type JsonValue } from '@meitheal/contracts';
import type { AppManifest } from './manifest-types.js';

/**
 * Fields excluded from the content digest because they may vary across builds
 * without changing the contract (build provenance).
 */
export function stripProvenanceForDigest(manifest: AppManifest): JsonValue {
  const { provenance: _provenance, ...rest } = manifest as AppManifest & {
    provenance?: unknown;
  };
  void _provenance;
  return rest as unknown as JsonValue;
}

/** Canonical JSON form of a manifest (full, including provenance if present). */
export function canonicalManifest(manifest: AppManifest): string {
  return canonicalize(manifest);
}

/**
 * SHA-256 digest of the canonical JSON of the manifest **excluding** provenance.
 * Equal contracts always produce equal digests.
 */
export async function manifestDigest(manifest: AppManifest): Promise<Digest> {
  return digestJson(stripProvenanceForDigest(manifest));
}
