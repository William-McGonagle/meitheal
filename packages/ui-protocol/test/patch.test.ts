import { describe, expect, it } from 'vitest';
import { applyPatch, checkStateVersion, validateUiTree } from '../src/index.js';
import type { UiNode } from '../src/index.js';
import { box, text } from './helpers.js';

describe('applyPatch', () => {
  const base: UiNode = box(
    [
      { id: 't1', type: 'Text', props: { content: 'one' } },
      { id: 't2', type: 'Text', props: { content: 'two' } },
    ],
    'root',
  );

  it('replaces a keyed node', () => {
    const result = applyPatch(base, {
      ops: [
        { op: 'replace', id: 't1', node: { id: 't1', type: 'Text', props: { content: 'ONE' } } },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.tree).toBeDefined();
    const child = result.tree!.children![0]!;
    expect(child.props['content']).toBe('ONE');
  });

  it('inserts a keyed node', () => {
    const result = applyPatch(base, {
      ops: [
        {
          op: 'insert',
          parentId: 'root',
          index: 1,
          node: { id: 't3', type: 'Text', props: { content: 'mid' } },
        },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.tree!.children).toHaveLength(3);
    expect(result.tree!.children![1]!.id).toBe('t3');
  });

  it('removes a keyed node', () => {
    const result = applyPatch(base, { ops: [{ op: 'remove', id: 't2' }] });
    expect(result.ok).toBe(true);
    expect(result.tree!.children).toHaveLength(1);
  });

  it('rejects patch that introduces an invalid node', () => {
    const result = applyPatch(base, {
      ops: [
        {
          op: 'replace',
          id: 't1',
          node: { id: 't1', type: 'script', props: {} },
        },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'UNKNOWN_TYPE')).toBe(true);
  });

  it('rejects patch that smuggles className', () => {
    const result = applyPatch(base, {
      ops: [
        {
          op: 'insert',
          parentId: 'root',
          index: 0,
          node: { type: 'Box', props: { className: 'x' }, children: [text('z')] },
        },
      ],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects remove of missing id', () => {
    const result = applyPatch(base, { ops: [{ op: 'remove', id: 'missing' }] });
    expect(result.ok).toBe(false);
  });

  it('rejects remove of root', () => {
    const result = applyPatch(base, { ops: [{ op: 'remove', id: 'root' }] });
    expect(result.ok).toBe(false);
  });

  it('rejects empty ops', () => {
    const result = applyPatch(base, { ops: [] });
    expect(result.ok).toBe(false);
  });

  it('result tree independently validates', () => {
    const result = applyPatch(base, {
      ops: [
        { op: 'replace', id: 't2', node: { id: 't2', type: 'Text', props: { content: 'ok' } } },
      ],
    });
    expect(result.ok).toBe(true);
    expect(validateUiTree(result.tree!).ok).toBe(true);
  });
});

describe('checkStateVersion', () => {
  it('accepts strictly increasing versions', () => {
    expect(checkStateVersion(0, 1)).toEqual({ ok: true });
    expect(checkStateVersion(5, 6)).toEqual({ ok: true });
  });

  it('rejects stale versions', () => {
    expect(checkStateVersion(5, 4).ok).toBe(false);
    expect(checkStateVersion(5, 4).reason).toBe('stale');
  });

  it('rejects duplicate versions', () => {
    expect(checkStateVersion(5, 5).ok).toBe(false);
    expect(checkStateVersion(5, 5).reason).toBe('duplicate');
  });

  it('rejects invalid versions', () => {
    expect(checkStateVersion(0, -1).reason).toBe('invalid');
    expect(checkStateVersion(0, 1.5).reason).toBe('invalid');
    expect(checkStateVersion(0, '1').reason).toBe('invalid');
  });
});
