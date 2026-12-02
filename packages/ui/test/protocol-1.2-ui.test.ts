import { describe, expect, it } from 'vitest';
import { validateUiTree, type UiNode } from '@meitheal/ui-protocol';
import { EmptyState, Table, VStack } from '../src/index.js';

function expectValid(node: UiNode, actions: string[] = []): void {
  const r = validateUiTree(node, {
    declaredActions: new Set(actions),
    skipSerializedSize: true,
  });
  expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
}

describe('ui 1.2 — EmptyState actions', () => {
  it('emits actions array', () => {
    const node = EmptyState({
      title: 'Empty',
      actions: [{ label: 'Load', onClick: { action: 'load' }, variant: 'primary' }],
    });
    expect(node.props['actions']).toHaveLength(1);
    expectValid(node, ['load']);
  });
});

describe('ui 1.2 — Table rich cells + density + maxWidth', () => {
  it('accepts badge and link cells', () => {
    const node = Table({
      caption: 'Customers',
      density: 'normal',
      columns: [
        { key: 'name', header: 'Name' },
        { key: 'active', header: 'Status' },
      ],
      rows: [
        {
          key: 'c1',
          name: { kind: 'link', href: '/customers/c1', label: 'Acme' },
          active: { kind: 'badge', label: 'Active', variant: 'success' },
        },
      ],
    });
    expectValid(node);
  });

  it('rejects unsafe link cells at validation', () => {
    expect(() =>
      Table({
        caption: 'Bad',
        columns: [{ key: 'name', header: 'Name' }],
        rows: [{ name: { kind: 'link', href: 'javascript:alert(1)', label: 'x' } }],
      }),
    ).toThrow(/HTML or script|javascript/i);

    const node = Table({
      caption: 'Bad',
      columns: [{ key: 'name', header: 'Name' }],
      rows: [{ name: { kind: 'link', href: 'https://evil.example', label: 'x' } }],
    });
    const r = validateUiTree(node, { skipSerializedSize: true });
    expect(r.ok).toBe(false);
  });

  it('layout maxWidth is accepted', () => {
    const node = VStack({
      maxWidth: 'xl',
      children: EmptyState({ title: 'Hi' }),
    });
    expect(node.props['maxWidth']).toBe('xl');
    expectValid(node);
  });
});
