/**
 * Pure host-side safety walk for tests. Mirrors renderer allowlist decisions
 * without mounting Astryx — asserts no raw HTML/style/script ever leaves the host.
 */

import {
  MAX_NODE_COUNT,
  MAX_TREE_DEPTH,
  measureTree,
  resolveTableRowKey,
  sanitizeText,
  type UiNode,
} from '@meitheal/ui-protocol';
import { resolveImageSource, type ArtifactImageResolver } from './images';
import { filterNodeProps, isBannedPropKey } from './props';
import { isInternalRoute } from '@meitheal/ui-protocol';

export interface SafetyEmitNode {
  readonly type: string;
  readonly text: readonly string[];
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly SafetyEmitNode[];
  readonly error?: string;
}

export interface SafetyEmitResult {
  readonly root: SafetyEmitNode;
  readonly serialized: string;
  readonly errors: readonly string[];
}

function walk(
  node: UiNode,
  depth: number,
  resolver: ArtifactImageResolver | undefined,
  errors: string[],
): SafetyEmitNode {
  if (depth > MAX_TREE_DEPTH) {
    errors.push('depth exceeded');
    return { type: 'Error', text: ['depth exceeded'], attrs: {}, children: [], error: 'depth' };
  }
  const filtered = filterNodeProps(node.type, node.props);
  if (!filtered.ok) {
    errors.push(filtered.reason);
    return {
      type: 'Error',
      text: [filtered.reason],
      attrs: {},
      children: [],
      error: filtered.code,
    };
  }

  const text: string[] = [];
  const attrs: Record<string, string> = { 'data-type': filtered.type };
  const props = filtered.props;

  for (const [key, value] of Object.entries(props)) {
    if (isBannedPropKey(key)) {
      errors.push(`banned ${key}`);
      return {
        type: 'Error',
        text: [`banned ${key}`],
        attrs: {},
        children: [],
        error: 'BANNED_PROP',
      };
    }
    if (typeof value === 'string') {
      text.push(sanitizeText(value));
    }
  }

  if (filtered.type === 'Link') {
    const href = typeof props['href'] === 'string' ? props['href'] : '';
    const external = props['external'] === true;
    if (external || !isInternalRoute(href)) {
      attrs['live-anchor'] = 'false';
    } else {
      attrs['live-anchor'] = 'host-handler';
      attrs['route'] = href;
    }
    // Never emit href as a live attribute for external/unsafe.
  }

  if (filtered.type === 'Image') {
    const resolved = resolveImageSource(props['source'], resolver);
    if (!resolved.ok) {
      errors.push(resolved.reason);
      return {
        type: 'Error',
        text: [resolved.reason],
        attrs: {},
        children: [],
        error: 'IMAGE',
      };
    }
    attrs['src'] = resolved.src;
    attrs['alt'] = sanitizeText(String(props['alt'] ?? ''));
  }

  if (filtered.type === 'Table') {
    const rowKey = typeof props['rowKey'] === 'string' ? props['rowKey'] : undefined;
    const rows = Array.isArray(props['rows']) ? props['rows'] : [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row !== null && typeof row === 'object' && !Array.isArray(row)) {
        const key = resolveTableRowKey(row as Record<string, unknown>, rowKey) ?? `idx-${i}`;
        attrs[`row-${i}`] = key;
      }
    }
  }

  if (filtered.type === 'Dialog') {
    attrs['aria-modal'] = 'true';
    attrs['open'] = props['open'] === true ? 'true' : 'false';
    attrs['host-dialog'] = 'true';
  }

  const children = (node.children ?? []).map((c) => walk(c, depth + 1, resolver, errors));
  return { type: filtered.type, text, attrs, children };
}

function serialize(node: SafetyEmitNode): string {
  const attr = Object.entries(node.attrs)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(' ');
  const kids = node.children.map(serialize).join('');
  const body = node.text.map((t) => t.replace(/</g, '&lt;')).join('');
  return `<${node.type}${attr ? ` ${attr}` : ''}>${body}${kids}</${node.type}>`;
}

export function emitSafetyTree(
  tree: UiNode,
  options: { resolveArtifactImage?: ArtifactImageResolver } = {},
): SafetyEmitResult {
  const errors: string[] = [];
  const metrics = measureTree(tree);
  if (metrics.depth > MAX_TREE_DEPTH || metrics.nodeCount > MAX_NODE_COUNT) {
    const msg = 'tree limits exceeded';
    errors.push(msg);
    const root: SafetyEmitNode = {
      type: 'Error',
      text: [msg],
      attrs: {},
      children: [],
      error: 'LIMIT',
    };
    return { root, serialized: serialize(root), errors };
  }
  const root = walk(tree, 1, options.resolveArtifactImage, errors);
  return { root, serialized: serialize(root), errors };
}

/** Assert serialized host output never contains raw script/style injection vectors. */
export function assertNoHostileMarkup(serialized: string): void {
  const lower = serialized.toLowerCase();
  // Raw script elements (not escaped text content).
  if (/<script[\s>]/.test(lower)) throw new Error('script tag emitted');
  // Live URL schemes in attributes only — plain text may mention the word.
  if (/\b(href|src)\s*=\s*["']?\s*javascript:/i.test(serialized)) {
    throw new Error('javascript: URL attribute emitted');
  }
  if (lower.includes('dangerouslysetinnerhtml')) throw new Error('dangerouslySetInnerHTML emitted');
  if (/style\s*=\s*\{/.test(serialized)) throw new Error('style object emitted');
}
