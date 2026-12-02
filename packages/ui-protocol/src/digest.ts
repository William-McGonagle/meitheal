import { canonicalize, digestJson, type Digest } from '@meitheal/contracts';
import type { UiNode } from './tree.js';

/**
 * Deterministic canonical JSON form of a UI tree (RFC 8785-style via contracts).
 * Useful for caching and snapshot tests.
 */
export function canonicalizeTree(tree: UiNode): string {
  return canonicalize(tree);
}

/** SHA-256 digest of the canonical tree form (`sha256:<hex>`). */
export async function treeDigest(tree: UiNode): Promise<Digest> {
  return digestJson(tree);
}
