import { describe, expect, it } from 'vitest';
import { canonicalizeTree, treeDigest } from '../src/index.js';
import { box, text } from './helpers.js';

describe('tree digest', () => {
  it('canonicalizeTree is key-order independent', () => {
    const a = { type: 'Text', props: { content: 'x', variant: 'body' } };
    const b = { type: 'Text', props: { variant: 'body', content: 'x' } };
    expect(canonicalizeTree(a)).toBe(canonicalizeTree(b));
  });

  it('treeDigest is deterministic', async () => {
    const tree = box([text('Hello')], 'root');
    const d1 = await treeDigest(tree);
    const d2 = await treeDigest(tree);
    expect(d1).toBe(d2);
    expect(d1).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('different trees produce different digests', async () => {
    const a = await treeDigest(box([text('a')]));
    const b = await treeDigest(box([text('b')]));
    expect(a).not.toBe(b);
  });
});
