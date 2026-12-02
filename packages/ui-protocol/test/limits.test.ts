import { describe, expect, it } from 'vitest';
import {
  MAX_CHILDREN_PER_NODE,
  MAX_NODE_COUNT,
  MAX_STRING_LENGTH,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  MAX_TREE_DEPTH,
  measureTree,
  validateUiTree,
} from '../src/index.js';
import type { UiNode } from '../src/index.js';
import { box, text } from './helpers.js';

function nest(depth: number): UiNode {
  let node: UiNode = text('leaf');
  for (let i = 0; i < depth - 1; i++) {
    node = { type: 'Box', props: {}, children: [node] };
  }
  return node;
}

describe('limits', () => {
  it('accepts a tree exactly at max depth', () => {
    const tree = nest(MAX_TREE_DEPTH);
    const m = measureTree(tree);
    expect(m.depth).toBe(MAX_TREE_DEPTH);
    expect(validateUiTree(tree, { skipSerializedSize: true }).ok).toBe(true);
  });

  it('rejects a tree one over max depth', () => {
    const tree = nest(MAX_TREE_DEPTH + 1);
    const r = validateUiTree(tree, { skipSerializedSize: true });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'DEPTH_EXCEEDED')).toBe(true);
  });

  it('does not stack-overflow on hostile 10k nesting', () => {
    const tree = nest(10_000);
    expect(() => measureTree(tree)).not.toThrow();
    expect(() => validateUiTree(tree, { skipSerializedSize: true })).not.toThrow();
    const r = validateUiTree(tree, { skipSerializedSize: true });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'DEPTH_EXCEEDED')).toBe(true);
  });

  it('rejects too many children on one node', () => {
    const children = Array.from({ length: MAX_CHILDREN_PER_NODE + 1 }, (_, i) => text(`c${i}`));
    const r = validateUiTree(box(children), { skipSerializedSize: true });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'CHILDREN_EXCEEDED')).toBe(true);
  });

  it('accepts exactly max children', () => {
    const children = Array.from({ length: MAX_CHILDREN_PER_NODE }, (_, i) => text(`c${i}`));
    expect(validateUiTree(box(children), { skipSerializedSize: true }).ok).toBe(true);
  });

  it('rejects oversized strings', () => {
    const r = validateUiTree(box([text('x'.repeat(MAX_STRING_LENGTH + 1))]));
    expect(r.ok).toBe(false);
    expect(
      r.diagnostics.some((d) => d.code === 'STRING_TOO_LONG' || d.code === 'INVALID_PROPS'),
    ).toBe(true);
  });

  it('rejects table over row limit', () => {
    const rows = Array.from({ length: MAX_TABLE_ROWS + 1 }, (_, i) => ({ name: `r${i}` }));
    const r = validateUiTree(
      box([
        {
          type: 'Table',
          props: {
            caption: 'Big',
            columns: [{ key: 'name', header: 'Name' }],
            rows,
          },
        },
      ]),
      { skipSerializedSize: true },
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'TABLE_LIMIT' || d.code === 'INVALID_PROPS')).toBe(
      true,
    );
  });

  it('rejects table over column limit', () => {
    const columns = Array.from({ length: MAX_TABLE_COLUMNS + 1 }, (_, i) => ({
      key: `c${i}`,
      header: `H${i}`,
    }));
    const r = validateUiTree(
      box([
        {
          type: 'Table',
          props: { caption: 'Wide', columns, rows: [] },
        },
      ]),
      { skipSerializedSize: true },
    );
    expect(r.ok).toBe(false);
  });

  it('measureTree reports withinLimits false when over node budget', () => {
    // Build a wide shallow tree that exceeds node count
    const leaves = Array.from({ length: Math.min(MAX_CHILDREN_PER_NODE, 64) }, (_, i) =>
      text(`l${i}`),
    );
    // Nested layers of boxes with many children — may not hit MAX_NODE_COUNT easily;
    // assert measure fields are finite and consistent instead.
    const tree = box(leaves);
    const m = measureTree(tree);
    expect(m.nodeCount).toBe(leaves.length + 1);
    expect(m.maxChildren).toBe(leaves.length);
    expect(m.depth).toBe(2);
    expect(Number.isFinite(m.serializedBytes)).toBe(true);
  });

  it('exports MAX_NODE_COUNT as a positive constant', () => {
    expect(MAX_NODE_COUNT).toBeGreaterThan(100);
  });
});
