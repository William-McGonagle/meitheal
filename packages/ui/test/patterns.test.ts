import { describe, expect, it } from 'vitest';
import { validateUiTree, type UiNode } from '@meitheal/ui-protocol';
import {
  DataListLayout,
  EmptyCollection,
  PageHeader,
  PaginationBar,
  RecordLayout,
  StatusBadge,
  Table,
  Text,
  Toolbar,
} from '../src/index.js';

function expectValid(node: UiNode, actions: string[] = []): void {
  const r = validateUiTree(node, {
    declaredActions: new Set(actions),
    skipSerializedSize: true,
  });
  expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
}

describe('ui patterns', () => {
  it('PageHeader emits title + primary action', () => {
    const node = PageHeader({
      title: 'Customers',
      description: 'Workspace list',
      actions: [{ label: 'Reload', onClick: { action: 'reload' }, variant: 'secondary' }],
    });
    expect(node.type).toBe('HStack');
    expectValid(node, ['reload']);
  });

  it('EmptyCollection wires EmptyState.actions', () => {
    const node = EmptyCollection({
      title: 'No data',
      description: 'Try again',
      primaryAction: { label: 'Load', onClick: { action: 'boot' } },
    });
    expect(node.type).toBe('EmptyState');
    expect(node.props['actions']).toEqual([
      { label: 'Load', onClick: { action: 'boot' }, variant: 'primary' },
    ]);
    expectValid(node, ['boot']);
  });

  it('PaginationBar disables edges', () => {
    const node = PaginationBar({
      page: 1,
      pageCount: 3,
      onPrev: { action: 'prev' },
      onNext: { action: 'next' },
    });
    expectValid(node, ['prev', 'next']);
  });

  it('StatusBadge maps active → success', () => {
    const node = StatusBadge({ status: 'active' });
    expect(node.type).toBe('Badge');
    expect(node.props['variant']).toBe('success');
    expectValid(node);
  });

  it('DataListLayout composes a valid list page', () => {
    const node = DataListLayout({
      header: PageHeader({ title: 'Items' }),
      toolbar: Toolbar({
        leading: Text({ content: 'Filter' }),
        trailing: Text({ content: 'Actions' }),
      }),
      body: Table({
        caption: 'Items',
        columns: [
          { key: 'key', header: 'Id' },
          { key: 'name', header: 'Name' },
        ],
        rows: [{ key: '1', name: 'Acme' }],
        rowKey: 'key',
      }),
      footer: PaginationBar({
        page: 1,
        pageCount: 1,
        onPrev: { action: 'prev' },
        onNext: { action: 'next' },
      }),
    });
    expect(node.props['maxWidth']).toBe('xl');
    expectValid(node, ['prev', 'next']);
  });

  it('RecordLayout validates with sidebar', () => {
    const node = RecordLayout({
      header: PageHeader({ title: 'Acme' }),
      main: Text({ content: 'Main' }),
      sidebar: Text({ content: 'Side' }),
    });
    expectValid(node);
  });
});
