import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import {
  assertValidOutgoingPatch,
  assertValidOutgoingTree,
  patchAsJson,
  sanitizeNavigate,
  sanitizeToast,
  treeAsJson,
} from '../src/ui/ui-validate.js';

describe('ui-validate trees', () => {
  it('accepts Text and Stack trees', () => {
    const text = assertValidOutgoingTree({
      type: 'Text',
      props: { content: 'hi' },
    });
    expect(treeAsJson(text.tree)).toMatchObject({ type: 'Text' });

    const stack = assertValidOutgoingTree({
      type: 'Stack',
      id: 'root',
      props: { gap: 'md' },
      children: [{ type: 'Text', props: { content: 'child' } }],
    });
    expect(stack.tree.children?.length).toBe(1);
  });

  it('rejects unknown components and non-objects', () => {
    expect(() => assertValidOutgoingTree({ type: 'Iframe', props: {} })).toThrow(PlatformError);
    expect(() => assertValidOutgoingTree(null)).toThrow(PlatformError);
    expect(() => assertValidOutgoingTree([])).toThrow(PlatformError);
    expect(() => assertValidOutgoingTree('x')).toThrow(PlatformError);
  });

  it('rejects banned props', () => {
    expect(() =>
      assertValidOutgoingTree({
        type: 'Box',
        props: { dangerouslySetInnerHTML: { __html: '<img>' } },
      }),
    ).toThrow(PlatformError);
  });
});

describe('ui-validate patches', () => {
  it('accepts structural patches without form-context full-tree checks', () => {
    const { patch } = assertValidOutgoingPatch({
      ops: [
        {
          op: 'replace',
          id: 'draft',
          node: {
            type: 'TextInput',
            id: 'draft',
            props: { name: 'draft', label: 'Title', value: 'x' },
          },
        },
      ],
    });
    expect(patch.ops).toHaveLength(1);
    expect(patchAsJson(patch)).toMatchObject({ ops: [{ op: 'replace' }] });
  });

  it('accepts row-level table ops', () => {
    const { patch } = assertValidOutgoingPatch({
      ops: [
        {
          op: 'insertRow',
          tableId: 'table',
          index: 0,
          row: { key: 'r1', title: 'Hello' },
        },
      ],
    });
    expect(patch.ops[0]?.op).toBe('insertRow');
  });

  it('rejects empty and malformed patches', () => {
    expect(() => assertValidOutgoingPatch({ ops: [] })).toThrow(PlatformError);
    expect(() => assertValidOutgoingPatch({ ops: [{ op: 'nope' }] })).toThrow(PlatformError);
    expect(() => assertValidOutgoingPatch(null)).toThrow(PlatformError);
  });
});

describe('ui-validate side channels', () => {
  it('sanitizes navigate routes', () => {
    expect(sanitizeNavigate('/apps/x')).toBe('/apps/x');
    expect(sanitizeNavigate('/')).toBe('/');
    expect(sanitizeNavigate('//evil')).toBeUndefined();
    expect(sanitizeNavigate('https://x')).toBeUndefined();
    expect(sanitizeNavigate('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeNavigate(12)).toBeUndefined();
  });

  it('sanitizes toasts', () => {
    expect(sanitizeToast({ message: 'ok' })).toEqual({ message: 'ok' });
    expect(sanitizeToast({ message: 'ok', tone: 'success' })).toEqual({
      message: 'ok',
      tone: 'success',
    });
    expect(sanitizeToast({ message: 'ok', tone: 'danger' })).toEqual({
      message: 'ok',
      tone: 'danger',
    });
    expect(sanitizeToast({ message: 'ok', tone: 'nope' })).toEqual({ message: 'ok' });
    expect(sanitizeToast({ message: '' })).toBeUndefined();
    expect(sanitizeToast(null)).toBeUndefined();
    expect(sanitizeToast(undefined)).toBeUndefined();
    expect(sanitizeToast({ message: 'x'.repeat(10_000) })).toBeUndefined();
  });

  it('rejects nested banned props in children', () => {
    expect(() =>
      assertValidOutgoingTree({
        type: 'Stack',
        props: { gap: 'sm' },
        children: [
          {
            type: 'Box',
            props: { onClick: 'alert(1)' },
          },
        ],
      }),
    ).toThrow(PlatformError);
  });
});
