import { describe, expect, it } from 'vitest';
import { applyPatch, canonicalizeTree, validateUiTree, type UiNode } from '@meitheal/ui-protocol';
import { z } from 'zod';
import {
  Box,
  Button,
  Card,
  Dialog,
  Field,
  Form,
  Grid,
  Heading,
  HStack,
  Image,
  Label,
  LabelText,
  List,
  Table,
  Text,
  TextInput,
  VStack,
  action,
  createViewSession,
  defineView,
  diffTrees,
  diffTreesVerified,
  ui,
  verifyPatchRoundTrip,
} from '../src/index.js';
import { cor, createPrng, mutateTree, pin, randomTree } from './helpers.js';

const DIGEST = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function expectValid(node: UiNode, actions: string[] = []): void {
  const r = validateUiTree(node, {
    declaredActions: new Set(actions),
    skipSerializedSize: true,
  });
  expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
}

describe('ui 1.1 — Grid', () => {
  it('emits Grid with integer columns', () => {
    const node = Grid({
      id: 'g',
      columns: 3,
      gap: 'md',
      children: [Text({ content: 'a' }), Text({ content: 'b' })],
    });
    expect(node.type).toBe('Grid');
    expect(node.props['columns']).toBe(3);
    expectValid(node);
  });

  it('emits responsive columns token set', () => {
    const node = Grid({
      columns: { base: 1, md: 2, lg: 4 },
      children: Text({ content: 'x' }),
    });
    expect(node.props['columns']).toEqual({ base: 1, md: 2, lg: 4 });
    expectValid(node);
  });

  it('rejects unknown Grid props at authoring time', () => {
    expect(() =>
      Grid({ columns: 2, children: Text({ content: 'x' }), ...({ className: 'x' } as object) }),
    ).toThrow();
  });
});

describe('ui 1.1 — Dialog', () => {
  it('emits Dialog with host-owned open flag', () => {
    const close = action('close', z.undefined());
    const node = Dialog({
      id: 'dlg',
      title: 'Confirm',
      open: true,
      onClose: close,
      children: Text({ content: 'Sure?' }),
    });
    expect(node.type).toBe('Dialog');
    expect(node.props['open']).toBe(true);
    expectValid(node, ['close']);
  });

  it('rejects Dialog without title', () => {
    expect(() => Dialog({ title: '', open: false, children: Text({ content: 'x' }) })).toThrow();
  });
});

describe('ui 1.1 — Image', () => {
  it('emits artifact Image', () => {
    const node = Image({
      alt: 'Logo',
      width: 'md',
      source: { kind: 'artifact', digest: DIGEST, path: 'assets/logo.png' },
    });
    expect(node.type).toBe('Image');
    expectValid(node);
  });

  it('emits data Image', () => {
    const node = Image({
      alt: 'Dot',
      source: { kind: 'data', mediaType: 'image/png', base64: 'iVBORw0KGgo=' },
    });
    expectValid(node);
  });

  it('rejects path traversal in authoring', () => {
    expect(() =>
      Image({
        alt: 'x',
        source: { kind: 'artifact', digest: DIGEST, path: '../secret' },
      }),
    ).toThrow();
  });

  it('requires alt', () => {
    expect(() =>
      Image({
        alt: '',
        source: { kind: 'data', mediaType: 'image/png', base64: 'AAAA' },
      }),
    ).toThrow();
  });
});

describe('ui 1.1 — Field and Label', () => {
  it('Field is first-class with one control child', () => {
    const node = Form({
      children: Field({
        label: 'Email',
        description: 'Work',
        error: 'Required',
        children: TextInput({ name: 'email', label: 'Email' }),
      }),
    });
    expect(node.children![0]!.type).toBe('Field');
    expect(node.children![0]!.children).toHaveLength(1);
    expectValid(node);
  });

  it('rejects Field with non-control child', () => {
    expect(() =>
      Field({
        label: 'X',
        children: Text({ content: 'nope' }),
      }),
    ).toThrow();
  });

  it('Label is first-class', () => {
    const node = Label({ content: 'Name', tone: 'neutral' });
    expect(node.type).toBe('Label');
    expectValid(node);
  });

  it('LabelText alias still emits Text variant=label', () => {
    const node = LabelText({ content: 'Legacy' });
    expect(node.type).toBe('Text');
    expect(node.props['variant']).toBe('label');
    expectValid(node);
  });
});

describe('ui 1.1 — role / aria props', () => {
  it('Box accepts closed role enum', () => {
    const node = Box({
      role: 'main',
      ariaLabel: 'Main content',
      children: Text({ id: 't', content: 'Hi' }),
    });
    expect(node.props['role']).toBe('main');
    expectValid(node);
  });

  it('Card accepts ariaDescribedBy when id exists in tree', () => {
    const tree = Box({
      id: 'root',
      children: [
        Text({ id: 'help', content: 'Help' }),
        Card({
          id: 'c',
          ariaDescribedBy: 'help',
          children: Text({ content: 'body' }),
        }),
      ],
    });
    expectValid(tree);
  });

  it('rejects dangling ariaDescribedBy via protocol validation', () => {
    const tree = Box({
      ariaDescribedBy: 'missing',
      children: Text({ content: 'x' }),
    });
    const r = validateUiTree(tree, { skipSerializedSize: true });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'DANGLING_ARIA')).toBe(true);
  });

  it('List accepts role=list', () => {
    expectValid(
      List({
        role: 'list',
        children: [Text({ id: 'i1', content: 'a' })],
      }),
    );
  });

  it('VStack accepts role=group', () => {
    expectValid(VStack({ role: 'group', children: Text({ content: 'x' }) }));
  });
});

describe('ui 1.1 — Table row keys and row patches', () => {
  it('Table emits rowKey prop', () => {
    const node = Table({
      id: 'tbl',
      caption: 'People',
      columns: [
        { key: 'id', header: 'Id' },
        { key: 'name', header: 'Name' },
      ],
      rowKey: 'id',
      rows: [
        { id: '1', name: 'Ada' },
        { id: '2', name: 'Bob' },
      ],
    });
    expect(node.props['rowKey']).toBe('id');
    expectValid(node);
  });

  it('rejects duplicate row keys at authoring', () => {
    expect(() =>
      Table({
        caption: 'T',
        columns: [{ key: 'name', header: 'Name' }],
        rows: [
          { key: '1', name: 'A' },
          { key: '1', name: 'B' },
        ],
      }),
    ).toThrow();
  });

  it('diffTrees emits insertRow and removeRow', () => {
    const before = Box({
      id: 'root',
      children: [
        Table({
          id: 'tbl',
          caption: 'T',
          columns: [{ key: 'name', header: 'Name' }],
          rows: [
            { key: '1', name: 'Ada' },
            { key: '2', name: 'Bob' },
          ],
        }),
      ],
    });
    const after = Box({
      id: 'root',
      children: [
        Table({
          id: 'tbl',
          caption: 'T',
          columns: [{ key: 'name', header: 'Name' }],
          rows: [
            { key: '1', name: 'Ada' },
            { key: '3', name: 'Grace' },
          ],
        }),
      ],
    });
    const patch = diffTreesVerified(before, after);
    expect(patch.ops.some((o) => o.op === 'removeRow' && o.rowKey === '2')).toBe(true);
    expect(patch.ops.some((o) => o.op === 'insertRow')).toBe(true);
    expect(verifyPatchRoundTrip(before, after, patch)).toBe(true);
  });

  it('diffTrees with rowKey column emits replaceRow', () => {
    const before = Table({
      id: 'tbl',
      caption: 'T',
      columns: [
        { key: 'id', header: 'Id' },
        { key: 'name', header: 'Name' },
      ],
      rowKey: 'id',
      rows: [{ id: '1', name: 'Ada' }],
    });
    const after = Table({
      id: 'tbl',
      caption: 'T',
      columns: [
        { key: 'id', header: 'Id' },
        { key: 'name', header: 'Name' },
      ],
      rowKey: 'id',
      rows: [{ id: '1', name: 'Ada Lovelace' }],
    });
    const patch = diffTrees(before, after);
    expect(patch.ops).toEqual([
      {
        op: 'replaceRow',
        tableId: 'tbl',
        rowKey: '1',
        row: { id: '1', name: 'Ada Lovelace' },
      },
    ]);
    expect(verifyPatchRoundTrip(before, after, patch)).toBe(true);
  });

  it('unkeyed table still falls back to replace', () => {
    const before = Table({
      id: 'tbl',
      caption: 'T',
      columns: [{ key: 'name', header: 'Name' }],
      rows: [{ name: 'Ada' }],
    });
    const after = Table({
      id: 'tbl',
      caption: 'T',
      columns: [{ key: 'name', header: 'Name' }],
      rows: [{ name: 'Bob' }],
    });
    const patch = diffTreesVerified(before, after);
    expect(patch.ops[0]).toMatchObject({ op: 'replace', id: 'tbl' });
  });
});

describe('ui 1.1 — randomized row-aware round-trip', () => {
  it('property: apply(diff(a,b), a) === b including keyed tables', () => {
    const rand = createPrng(99);
    let checked = 0;
    let rowOpsSeen = 0;
    for (let i = 0; i < 100; i++) {
      const before = randomTree(rand);
      const after = mutateTree(rand, before);
      if (!validateUiTree(before, { skipSerializedSize: true }).ok) continue;
      if (!validateUiTree(after, { skipSerializedSize: true }).ok) continue;
      const patch = diffTreesVerified(before, after);
      expect(verifyPatchRoundTrip(before, after, patch)).toBe(true);
      const applied = applyPatch(before, patch, { skipSerializedSize: true });
      expect(applied.ok).toBe(true);
      expect(canonicalizeTree(applied.tree!)).toBe(canonicalizeTree(after));
      if (
        patch.ops.some((o) => o.op === 'replaceRow' || o.op === 'insertRow' || o.op === 'removeRow')
      ) {
        rowOpsSeen++;
      }
      checked++;
    }
    expect(checked).toBeGreaterThan(40);
    expect(rowOpsSeen).toBeGreaterThan(0);
  });
});

describe('ui 1.1 — session dialog open/close via state', () => {
  const view = defineView({
    id: 'demo.dialog',
    version: '1.1.0',
    initialState: { open: false, name: 'Ada' },
    actions: {
      open: {
        payload: z.undefined(),
        handler: (state) => ({ state: { ...state, open: true } }),
      },
      close: {
        payload: z.undefined(),
        handler: (state) => ({ state: { ...state, open: false } }),
      },
    },
    render: (state) =>
      Box({
        id: 'root',
        children: [
          Heading({ id: 'h', content: state.open ? 'Open' : 'Closed' }),
          Button({ id: 'openBtn', label: 'Open', onClick: { action: 'open' } }),
          Dialog({
            id: 'dlg',
            title: 'Hello',
            open: state.open,
            onClose: { action: 'close' },
            children: Text({ id: 'body', content: state.name }),
          }),
        ],
      }),
  });

  it('mount renders dialog closed from initial state', () => {
    const session = createViewSession(view, { sessionId: 's1', pinned: pin() });
    const mounted = session.mount(cor());
    expect(mounted.type).toBe('render');
    if (mounted.type !== 'render') return;
    const dlg = mounted.tree.children!.find((c) => c.id === 'dlg')!;
    expect(dlg.props['open']).toBe(false);
  });

  it('open action patches dialog open=true through state', () => {
    const session = createViewSession(view, { sessionId: 's2', pinned: pin() });
    const mounted = session.mount(cor());
    expect(mounted.type).toBe('render');
    if (mounted.type !== 'render') return;
    const result = session.dispatch({
      correlationId: cor(),
      actionId: 'open',
      stateVersion: 0,
    });
    expect(result.type).toBe('patch');
    if (result.type !== 'patch') return;
    expect(session.state().open).toBe(true);
    const dlg = session.tree()!.children!.find((c) => c.id === 'dlg')!;
    expect(dlg.props['open']).toBe(true);
    expect(result.patch.ops.length).toBeGreaterThan(0);
    const applied = applyPatch(mounted.tree, result.patch, { skipSerializedSize: true });
    expect(applied.ok).toBe(true);
    expect(canonicalizeTree(applied.tree!)).toBe(canonicalizeTree(session.tree()!));
  });

  it('close action returns dialog to closed', () => {
    const session = createViewSession(view, { sessionId: 's3', pinned: pin() });
    session.mount(cor());
    session.dispatch({ correlationId: cor(), actionId: 'open', stateVersion: 0 });
    const result = session.dispatch({
      correlationId: cor(),
      actionId: 'close',
      stateVersion: 1,
    });
    expect(result.type).toBe('patch');
    expect(session.state().open).toBe(false);
    const dlg = session.tree()!.children!.find((c) => c.id === 'dlg')!;
    expect(dlg.props['open']).toBe(false);
  });
});

describe('ui 1.1 — composition smoke', () => {
  it('composes Grid + Dialog + Image + Field', () => {
    const save = action('save', z.object({}).optional());
    const close = action('close', z.undefined());
    const tree = Box({
      id: 'root',
      role: 'main',
      children: [
        Grid({
          id: 'grid',
          columns: { base: 1, md: 2 },
          gap: 'sm',
          children: [
            Image({
              id: 'img',
              alt: 'Hero',
              source: { kind: 'artifact', digest: DIGEST, path: 'hero.png' },
            }),
            Form({
              id: 'form',
              onSubmit: save,
              children: Field({
                id: 'fld',
                label: 'Title',
                children: TextInput({ name: 'title', label: 'Title' }),
              }),
            }),
          ],
        }),
        Dialog({
          id: 'dlg',
          title: 'Info',
          open: false,
          onClose: close,
          children: Label({ content: 'Details' }),
        }),
      ],
    });
    expectValid(tree, ['save', 'close']);
  });
});

describe('ui 1.1 — authoring negatives', () => {
  it('rejects Grid columns outside 1-12', () => {
    expect(() => Grid({ columns: 13 as never, children: Text({ content: 'x' }) })).toThrow();
  });

  it('rejects Image with absolute artifact path', () => {
    expect(() =>
      Image({
        alt: 'x',
        source: { kind: 'artifact', digest: DIGEST, path: '/abs.png' },
      }),
    ).toThrow();
  });

  it('rejects Table rowKey that is not a column', () => {
    expect(() =>
      Table({
        caption: 'T',
        columns: [{ key: 'name', header: 'Name' }],
        rowKey: 'id',
        rows: [{ name: 'Ada' }],
      }),
    ).toThrow();
  });

  it('rejects Dialog open as non-boolean via schema', () => {
    expect(() =>
      Dialog({ title: 'T', open: 'yes' as never, children: Text({ content: 'x' }) }),
    ).toThrow();
  });

  it('Stack accepts ariaLabel', () => {
    expectValid(
      Box({
        children: [
          // ensure described target exists when used elsewhere
          Text({ id: 'hint', content: 'hint' }),
          VStack({
            ariaLabel: 'Section',
            role: 'region',
            children: Text({ content: 'body' }),
          }),
        ],
      }),
    );
  });

  it('HStack accepts complementary role', () => {
    expectValid(
      HStack({
        role: 'complementary',
        children: Text({ content: 'side' }),
      }),
    );
  });

  it('diff of identical keyed tables still returns a root replace', () => {
    const tree = Table({
      id: 'tbl',
      caption: 'T',
      columns: [{ key: 'name', header: 'Name' }],
      rows: [{ key: '1', name: 'Ada' }],
    });
    const patch = diffTrees(tree, tree);
    expect(patch.ops).toHaveLength(1);
    expect(patch.ops[0]?.op).toBe('replace');
  });

  it('ui namespace exports Grid Dialog Image', () => {
    expect(typeof ui.Grid).toBe('function');
    expect(typeof ui.Dialog).toBe('function');
    expect(typeof ui.Image).toBe('function');
    expect(typeof ui.Field).toBe('function');
  });

  it('Field description and error round-trip on the wire', () => {
    const node = Form({
      children: Field({
        label: 'N',
        description: 'Desc',
        error: 'Err',
        children: TextInput({ name: 'n', label: 'N' }),
      }),
    });
    expect(node.children![0]!.props['description']).toBe('Desc');
    expect(node.children![0]!.props['error']).toBe('Err');
    expectValid(node);
  });

  it('jpeg and webp data images author successfully', () => {
    expectValid(
      Image({
        alt: 'j',
        source: { kind: 'data', mediaType: 'image/jpeg', base64: 'AAAA' },
      }),
    );
    expectValid(
      Image({
        alt: 'w',
        source: { kind: 'data', mediaType: 'image/webp', base64: 'AAAA' },
      }),
    );
  });
});
