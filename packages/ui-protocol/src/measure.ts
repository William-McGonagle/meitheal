import { canonicalize } from '@meitheal/contracts';
import {
  MAX_CHILDREN_PER_NODE,
  MAX_NODE_COUNT,
  MAX_SERIALIZED_BYTES,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  MAX_TREE_DEPTH,
} from './limits.js';
export interface TreeMetrics {
  readonly depth: number;
  readonly nodeCount: number;
  readonly maxChildren: number;
  readonly tableRows: number;
  readonly tableColumns: number;
  readonly serializedBytes: number;
  readonly withinLimits: boolean;
}

interface Frame {
  node: unknown;
  depth: number;
}

/**
 * Iteratively measure a tree. Hostile depth cannot overflow the call stack.
 * Serialized size uses canonical JSON when possible; falls back to JSON.stringify.
 */
export function measureTree(tree: unknown): TreeMetrics {
  let depth = 0;
  let nodeCount = 0;
  let maxChildren = 0;
  let tableRows = 0;
  let tableColumns = 0;

  const stack: Frame[] = [{ node: tree, depth: 1 }];
  const seen = new Set<object>();

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    const { node, depth: d } = frame;

    if (node === null || typeof node !== 'object') continue;
    if (seen.has(node)) continue;
    seen.add(node);

    if (!Array.isArray(node) && 'type' in (node as object)) {
      nodeCount++;
      if (d > depth) depth = d;

      const n = node as Record<string, unknown>;
      const children = n['children'];
      if (Array.isArray(children)) {
        if (children.length > maxChildren) maxChildren = children.length;
        for (let i = children.length - 1; i >= 0; i--) {
          stack.push({ node: children[i], depth: d + 1 });
        }
      }

      if (n['type'] === 'Table' && n['props'] !== null && typeof n['props'] === 'object') {
        const props = n['props'] as Record<string, unknown>;
        const rows = props['rows'];
        const cols = props['columns'];
        if (Array.isArray(rows) && rows.length > tableRows) tableRows = rows.length;
        if (Array.isArray(cols) && cols.length > tableColumns) tableColumns = cols.length;
      }
    }
  }

  let serializedBytes: number;
  try {
    const canonical = canonicalize(tree);
    serializedBytes = new TextEncoder().encode(canonical).length;
  } catch {
    try {
      serializedBytes = new TextEncoder().encode(JSON.stringify(tree)).length;
    } catch {
      serializedBytes = Number.POSITIVE_INFINITY;
    }
  }

  const withinLimits =
    depth <= MAX_TREE_DEPTH &&
    nodeCount <= MAX_NODE_COUNT &&
    maxChildren <= MAX_CHILDREN_PER_NODE &&
    tableRows <= MAX_TABLE_ROWS &&
    tableColumns <= MAX_TABLE_COLUMNS &&
    serializedBytes <= MAX_SERIALIZED_BYTES;

  return {
    depth,
    nodeCount,
    maxChildren,
    tableRows,
    tableColumns,
    serializedBytes,
    withinLimits,
  };
}
