import { describe, expect, it } from 'vitest';
import { MAX_TREE_DEPTH, validateUiTree } from '@meitheal/ui-protocol';
import { assignMissingIds, Box, Text } from '../src/index.js';
import type { UiNode } from '@meitheal/ui-protocol';

function deepBox(depth: number): UiNode {
  let node: UiNode = Text({ id: 'leaf', content: 'end' });
  for (let i = 0; i < depth; i++) {
    node = Box({ id: `d${i}`, children: [node] });
  }
  return node;
}

describe('deep nesting limits', () => {
  it('accepts trees within MAX_TREE_DEPTH', () => {
    const tree = deepBox(MAX_TREE_DEPTH - 1);
    const result = validateUiTree(tree, { skipSerializedSize: true });
    expect(result.ok).toBe(true);
  });

  it('protocol rejects trees beyond MAX_TREE_DEPTH', () => {
    const tree = deepBox(MAX_TREE_DEPTH + 2);
    const result = validateUiTree(tree, { skipSerializedSize: true });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'DEPTH_EXCEEDED')).toBe(true);
  });

  it('assignMissingIds is deterministic', () => {
    const raw: UiNode = {
      type: 'Box',
      props: {},
      children: [
        { type: 'Text', props: { content: 'a' } },
        { type: 'Text', props: { content: 'b' } },
      ],
    };
    const a = assignMissingIds(raw);
    const b = assignMissingIds(raw);
    expect(a).toEqual(b);
    expect(a.id).toBe('root');
    expect(a.children?.[0]?.id).toBe('root_0');
  });
});
