import { describe, expect, it } from 'vitest';
import { applyPatch, canonicalizeTree, validateUiTree } from '@meitheal/ui-protocol';
import {
  Box,
  Card,
  List,
  Table,
  Text,
  diffTrees,
  diffTreesVerified,
  verifyPatchRoundTrip,
} from '../src/index.js';
import { createPrng, mutateTree, randomTree } from './helpers.js';

describe('diffTrees', () => {
  it('replaces a single text child', () => {
    const before = Box({
      id: 'root',
      children: [Text({ id: 't1', content: 'one' }), Text({ id: 't2', content: 'two' })],
    });
    const after = Box({
      id: 'root',
      children: [Text({ id: 't1', content: 'ONE' }), Text({ id: 't2', content: 'two' })],
    });
    const patch = diffTreesVerified(before, after);
    expect(patch.ops.length).toBe(1);
    expect(patch.ops[0]).toMatchObject({ op: 'replace', id: 't1' });
    expect(verifyPatchRoundTrip(before, after, patch)).toBe(true);
  });

  it('inserts and removes keyed list items', () => {
    const before = List({
      id: 'list',
      children: [
        Text({ id: 'a', content: 'a' }),
        Text({ id: 'b', content: 'b' }),
        Text({ id: 'c', content: 'c' }),
      ],
    });
    const after = List({
      id: 'list',
      children: [
        Text({ id: 'a', content: 'a' }),
        Text({ id: 'd', content: 'd' }),
        Text({ id: 'c', content: 'c' }),
      ],
    });
    const patch = diffTreesVerified(before, after);
    expect(patch.ops.some((o) => o.op === 'remove' && o.id === 'b')).toBe(true);
    expect(patch.ops.some((o) => o.op === 'insert')).toBe(true);
    expect(verifyPatchRoundTrip(before, after, patch)).toBe(true);
  });

  it('table row update yields replaceRow when rows are keyed', () => {
    const before = Card({
      id: 'root',
      children: [
        Table({
          id: 'tbl',
          caption: 'People',
          columns: [{ key: 'name', header: 'Name' }],
          rows: [
            { key: '1', name: 'Ada' },
            { key: '2', name: 'Bob' },
          ],
        }),
      ],
    });
    const after = Card({
      id: 'root',
      children: [
        Table({
          id: 'tbl',
          caption: 'People',
          columns: [{ key: 'name', header: 'Name' }],
          rows: [
            { key: '1', name: 'Ada Lovelace' },
            { key: '2', name: 'Bob' },
          ],
        }),
      ],
    });
    const patch = diffTreesVerified(before, after);
    expect(patch.ops).toHaveLength(1);
    expect(patch.ops[0]).toMatchObject({
      op: 'replaceRow',
      tableId: 'tbl',
      rowKey: '1',
    });
    expect(verifyPatchRoundTrip(before, after, patch)).toBe(true);
  });

  it('reorder of keyed children replaces parent', () => {
    const before = Box({
      id: 'root',
      children: [Text({ id: 'a', content: 'a' }), Text({ id: 'b', content: 'b' })],
    });
    const after = Box({
      id: 'root',
      children: [Text({ id: 'b', content: 'b' }), Text({ id: 'a', content: 'a' })],
    });
    const patch = diffTrees(before, after);
    expect(verifyPatchRoundTrip(before, after, patch)).toBe(true);
  });
});

describe('randomized diff round-trip', () => {
  it('property: apply(diff(a,b), a) === b for many trees', () => {
    const rand = createPrng(42);
    let checked = 0;
    for (let i = 0; i < 80; i++) {
      const before = randomTree(rand);
      const after = mutateTree(rand, before);
      if (!validateUiTree(before, { skipSerializedSize: true }).ok) continue;
      if (!validateUiTree(after, { skipSerializedSize: true }).ok) continue;
      const patch = diffTreesVerified(before, after);
      expect(verifyPatchRoundTrip(before, after, patch)).toBe(true);
      const applied = applyPatch(before, patch, { skipSerializedSize: true });
      expect(applied.ok).toBe(true);
      expect(canonicalizeTree(applied.tree!)).toBe(canonicalizeTree(after));
      checked++;
    }
    expect(checked).toBeGreaterThan(40);
  });
});
