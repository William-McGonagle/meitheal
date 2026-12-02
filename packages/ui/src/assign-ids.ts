import { nodeIdSchema, type UiNode } from '@meitheal/ui-protocol';

/**
 * Assign deterministic path-based ids to nodes that lack them.
 * Preserves author-provided ids. Ensures the tree is diffable.
 */
export function assignMissingIds(node: UiNode, pathId = 'root'): UiNode {
  const id = node.id ?? sanitizeId(pathId);
  const children = node.children?.map((child, index) => assignMissingIds(child, `${id}_${index}`));
  const out: UiNode = {
    type: node.type,
    props: node.props,
    id,
    ...(children !== undefined ? { children } : {}),
  };
  return out;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const candidate = cleaned.length > 0 ? cleaned : 'n';
  const parsed = nodeIdSchema.safeParse(candidate);
  if (parsed.success) return parsed.data;
  return `n${Math.abs(hash(raw)) % 1_000_000_000}`;
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return h;
}
