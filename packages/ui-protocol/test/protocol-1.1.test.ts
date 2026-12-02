import { describe, expect, it } from 'vitest';
import {
  COMPONENT_PROPS_SCHEMAS,
  COMPONENT_TYPES,
  MAX_DIALOG_DEPTH,
  MAX_IMAGE_DATA_BYTES,
  UI_PROTOCOL_VERSION,
  applyPatch,
  parseHostToAppEvent,
  validateUiTree,
  type UiNode,
} from '../src/index.js';
import { box, form, text, textInput, validRoot } from './helpers.js';

const DIGEST = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PNG_TINY = 'iVBORw0KGgo=';
const cor = 'cor_abcdefghijklmnopqrstuvwxyz0123456789ab';

function artifactImage(alt = 'Logo'): UiNode {
  return {
    type: 'Image',
    props: {
      alt,
      source: { kind: 'artifact', digest: DIGEST, path: 'assets/logo.png' },
    },
  };
}

function dataImage(alt = 'Dot'): UiNode {
  return {
    type: 'Image',
    props: {
      alt,
      source: { kind: 'data', mediaType: 'image/png', base64: PNG_TINY },
    },
  };
}

function keyedTable(rows: Array<Record<string, string | number | boolean | null>>): UiNode {
  return {
    id: 'tbl',
    type: 'Table',
    props: {
      caption: 'People',
      columns: [
        { key: 'id', header: 'Id' },
        { key: 'name', header: 'Name' },
      ],
      rowKey: 'id',
      rows,
    },
  };
}

describe('protocol 1.1 — Grid', () => {
  it('accepts integer column tokens 1-12', () => {
    for (let c = 1; c <= 12; c++) {
      expect(COMPONENT_PROPS_SCHEMAS.Grid.safeParse({ columns: c }).success).toBe(true);
    }
  });

  it('rejects column count 0 and 13', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Grid.safeParse({ columns: 0 }).success).toBe(false);
    expect(COMPONENT_PROPS_SCHEMAS.Grid.safeParse({ columns: 13 }).success).toBe(false);
  });

  it('accepts responsive column token set', () => {
    expect(
      COMPONENT_PROPS_SCHEMAS.Grid.safeParse({
        columns: { base: 1, sm: 2, md: 3, lg: 4 },
        gap: 'md',
      }).success,
    ).toBe(true);
  });

  it('rejects empty responsive columns object', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Grid.safeParse({ columns: {} }).success).toBe(false);
  });

  it('rejects unknown Grid props', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Grid.safeParse({ columns: 2, className: 'x' }).success).toBe(
      false,
    );
  });

  it('accepts a Grid tree with children', () => {
    const tree = validRoot([
      {
        type: 'Grid',
        props: { columns: 2, gap: 'sm' },
        children: [text('a'), text('b')],
      },
    ]);
    expect(validateUiTree(tree).ok).toBe(true);
  });

  it('rejects raw CSS template columns', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Grid.safeParse({ columns: '1fr 1fr' }).success).toBe(false);
  });
});

describe('protocol 1.1 — Dialog', () => {
  it('requires title and open', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Dialog.safeParse({}).success).toBe(false);
    expect(COMPONENT_PROPS_SCHEMAS.Dialog.safeParse({ title: 'T' }).success).toBe(false);
    expect(COMPONENT_PROPS_SCHEMAS.Dialog.safeParse({ title: 'T', open: false }).success).toBe(
      true,
    );
  });

  it('accepts onClose action ref', () => {
    const tree = validRoot([
      {
        type: 'Dialog',
        props: { title: 'Confirm', open: true, onClose: { action: 'close' } },
        children: [text('Body')],
      },
    ]);
    expect(validateUiTree(tree, { declaredActions: new Set(['close']) }).ok).toBe(true);
  });

  it('rejects undeclared onClose action', () => {
    const tree = validRoot([
      {
        type: 'Dialog',
        props: { title: 'X', open: true, onClose: { action: 'nope' } },
        children: [text('y')],
      },
    ]);
    const r = validateUiTree(tree, { declaredActions: new Set(['close']) });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'UNDECLARED_ACTION')).toBe(true);
  });

  it('rejects onClose as a string handler', () => {
    const r = validateUiTree(
      box([
        {
          type: 'Dialog',
          props: { title: 'X', open: true, onClose: 'window.close()' },
          children: [text('y')],
        },
      ]),
    );
    expect(r.ok).toBe(false);
  });

  it('allows Dialog nesting up to MAX_DIALOG_DEPTH', () => {
    let node: UiNode = {
      type: 'Dialog',
      props: { title: 'Inner', open: true },
      children: [text('deep')],
    };
    // Build nested dialogs of depth MAX_DIALOG_DEPTH
    for (let i = 1; i < MAX_DIALOG_DEPTH; i++) {
      node = {
        type: 'Dialog',
        props: { title: `L${i}`, open: true },
        children: [node],
      };
    }
    expect(validateUiTree(validRoot([node])).ok).toBe(true);
  });

  it('rejects Dialog nesting beyond MAX_DIALOG_DEPTH', () => {
    let node: UiNode = {
      type: 'Dialog',
      props: { title: 'Inner', open: true },
      children: [text('deep')],
    };
    for (let i = 0; i < MAX_DIALOG_DEPTH; i++) {
      node = {
        type: 'Dialog',
        props: { title: `L${i}`, open: true },
        children: [node],
      };
    }
    const r = validateUiTree(validRoot([node]));
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'DIALOG_NESTING')).toBe(true);
  });

  it('rejects unknown Dialog props', () => {
    expect(
      COMPONENT_PROPS_SCHEMAS.Dialog.safeParse({
        title: 'T',
        open: true,
        autofocus: true,
      }).success,
    ).toBe(false);
  });
});

describe('protocol 1.1 — Image', () => {
  it('accepts artifact source', () => {
    expect(validateUiTree(validRoot([artifactImage()])).ok).toBe(true);
  });

  it('accepts data source with png/jpeg/webp', () => {
    for (const mediaType of ['image/png', 'image/jpeg', 'image/webp'] as const) {
      const tree = validRoot([
        {
          type: 'Image',
          props: {
            alt: 'x',
            source: { kind: 'data', mediaType, base64: PNG_TINY },
          },
        },
      ]);
      expect(validateUiTree(tree).ok).toBe(true);
    }
  });

  it('requires alt text', () => {
    const r = validateUiTree(
      box([
        {
          type: 'Image',
          props: {
            source: { kind: 'data', mediaType: 'image/png', base64: PNG_TINY },
          },
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'A11Y_LABEL' || d.code === 'INVALID_PROPS')).toBe(
      true,
    );
  });

  it('rejects SVG media type', () => {
    const r = validateUiTree(
      box([
        {
          type: 'Image',
          props: {
            alt: 'x',
            source: { kind: 'data', mediaType: 'image/svg+xml', base64: PNG_TINY },
          },
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'IMAGE_SOURCE' || d.code === 'INVALID_PROPS')).toBe(
      true,
    );
  });

  it('rejects http URL as source', () => {
    expect(
      COMPONENT_PROPS_SCHEMAS.Image.safeParse({
        alt: 'x',
        source: { kind: 'url', href: 'https://evil.example/x.png' },
      }).success,
    ).toBe(false);
  });

  it('rejects src prop (banned)', () => {
    const r = validateUiTree(
      box([{ type: 'Image', props: { alt: 'x', src: 'https://evil.example/x.png' } }]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'BANNED_PROP' || d.code === 'UNKNOWN_PROP')).toBe(
      true,
    );
  });

  it('rejects path traversal in artifact path', () => {
    expect(
      COMPONENT_PROPS_SCHEMAS.Image.safeParse({
        alt: 'x',
        source: { kind: 'artifact', digest: DIGEST, path: '../etc/passwd' },
      }).success,
    ).toBe(false);
  });

  it('rejects absolute artifact path', () => {
    expect(
      COMPONENT_PROPS_SCHEMAS.Image.safeParse({
        alt: 'x',
        source: { kind: 'artifact', digest: DIGEST, path: '/etc/passwd' },
      }).success,
    ).toBe(false);
  });

  it('rejects scheme-bearing artifact path', () => {
    expect(
      COMPONENT_PROPS_SCHEMAS.Image.safeParse({
        alt: 'x',
        source: { kind: 'artifact', digest: DIGEST, path: 'https://x/y.png' },
      }).success,
    ).toBe(false);
  });

  it('rejects invalid digest format', () => {
    expect(
      COMPONENT_PROPS_SCHEMAS.Image.safeParse({
        alt: 'x',
        source: { kind: 'artifact', digest: 'sha1:deadbeef', path: 'a.png' },
      }).success,
    ).toBe(false);
  });

  it('rejects oversize base64 payload', () => {
    const oversized = 'A'.repeat(Math.ceil((MAX_IMAGE_DATA_BYTES + 64) / 3) * 4);
    const r = validateUiTree(
      box([
        {
          type: 'Image',
          props: {
            alt: 'big',
            source: { kind: 'data', mediaType: 'image/png', base64: oversized },
          },
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'IMAGE_SOURCE' || d.code === 'INVALID_PROPS')).toBe(
      true,
    );
  });

  it('rejects non-base64 characters', () => {
    expect(
      COMPONENT_PROPS_SCHEMAS.Image.safeParse({
        alt: 'x',
        source: { kind: 'data', mediaType: 'image/png', base64: '!!!!' },
      }).success,
    ).toBe(false);
  });

  it('Image is a leaf', () => {
    const r = validateUiTree(box([{ ...dataImage(), children: [text('nope')] }]));
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'LEAF_CHILDREN')).toBe(true);
  });
});

describe('protocol 1.1 — Field and Label', () => {
  it('accepts Label leaf', () => {
    expect(validateUiTree(validRoot([{ type: 'Label', props: { content: 'Name' } }])).ok).toBe(
      true,
    );
  });

  it('rejects Label with children', () => {
    const r = validateUiTree(
      box([{ type: 'Label', props: { content: 'X' }, children: [text('y')] }]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'LEAF_CHILDREN')).toBe(true);
  });

  it('accepts Field with exactly one form control', () => {
    const tree = form([
      {
        type: 'Field',
        props: { label: 'Email', description: 'Work email' },
        children: [textInput('email', 'Email')],
      },
    ]);
    expect(validateUiTree(tree).ok).toBe(true);
  });

  it('rejects Field with zero children', () => {
    const r = validateUiTree(form([{ type: 'Field', props: { label: 'X' }, children: [] }]));
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'FIELD_CHILDREN')).toBe(true);
  });

  it('rejects Field with two children', () => {
    const r = validateUiTree(
      form([
        {
          type: 'Field',
          props: { label: 'X' },
          children: [textInput('a', 'A'), textInput('b', 'B')],
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'FIELD_CHILDREN')).toBe(true);
  });

  it('rejects Field whose child is not a form control', () => {
    const r = validateUiTree(
      form([
        {
          type: 'Field',
          props: { label: 'X' },
          children: [text('not a control')],
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'FIELD_CHILDREN')).toBe(true);
  });

  it('rejects Field missing label', () => {
    const r = validateUiTree(
      form([
        {
          type: 'Field',
          props: {},
          children: [textInput('a', 'A')],
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'A11Y_LABEL')).toBe(true);
  });

  it('accepts Field error text', () => {
    expect(
      COMPONENT_PROPS_SCHEMAS.Field.safeParse({
        label: 'X',
        error: 'Required',
      }).success,
    ).toBe(true);
  });
});

describe('protocol 1.1 — role / aria semantics', () => {
  const roles = [
    'region',
    'group',
    'list',
    'listitem',
    'status',
    'alert',
    'navigation',
    'main',
    'complementary',
  ] as const;

  for (const role of roles) {
    it(`accepts role=${role} on Box`, () => {
      expect(validateUiTree(box([text('x')], undefined)).ok).toBe(true);
      const tree: UiNode = {
        type: 'Box',
        props: { role },
        children: [text('x')],
      };
      expect(validateUiTree(tree).ok).toBe(true);
    });
  }

  it('rejects unknown role strings', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Box.safeParse({ role: 'button' }).success).toBe(false);
    expect(COMPONENT_PROPS_SCHEMAS.Box.safeParse({ role: 'dialog' }).success).toBe(false);
  });

  it('accepts ariaLabel within text limits', () => {
    expect(
      validateUiTree({
        type: 'Box',
        props: { ariaLabel: 'Sidebar', role: 'complementary' },
        children: [text('x')],
      }).ok,
    ).toBe(true);
  });

  it('accepts ariaDescribedBy when target id exists', () => {
    const tree: UiNode = {
      id: 'root',
      type: 'Box',
      props: {},
      children: [
        { id: 'help', type: 'Text', props: { content: 'Helpful' } },
        {
          id: 'panel',
          type: 'Card',
          props: { ariaDescribedBy: 'help' },
          children: [text('body')],
        },
      ],
    };
    expect(validateUiTree(tree).ok).toBe(true);
  });

  it('rejects dangling ariaDescribedBy', () => {
    const r = validateUiTree({
      type: 'Box',
      props: { ariaDescribedBy: 'missing' },
      children: [text('x')],
    });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'DANGLING_ARIA')).toBe(true);
  });

  it('rejects unsafe control characters in ariaLabel', () => {
    const r = validateUiTree({
      type: 'Box',
      props: { ariaLabel: 'bad\u0000label' },
      children: [text('x')],
    });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'UNSAFE_TEXT' || d.code === 'INVALID_PROPS')).toBe(
      true,
    );
  });

  it('rejects role on Text (non-layout)', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Text.safeParse({ content: 'x', role: 'status' }).success).toBe(
      false,
    );
  });

  it('rejects raw aria-* prop names', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Box.safeParse({ 'aria-label': 'x' }).success).toBe(false);
  });
});

describe('protocol 1.1 — Table row identity', () => {
  it('accepts unkeyed tables (1.0.0 back-compat)', () => {
    const tree = validRoot([
      {
        type: 'Table',
        props: {
          caption: 'T',
          columns: [{ key: 'name', header: 'Name' }],
          rows: [{ name: 'Ada' }],
        },
      },
    ]);
    expect(validateUiTree(tree).ok).toBe(true);
  });

  it('accepts explicit rows[].key', () => {
    const tree = validRoot([
      {
        type: 'Table',
        props: {
          caption: 'T',
          columns: [{ key: 'name', header: 'Name' }],
          rows: [
            { key: '1', name: 'Ada' },
            { key: '2', name: 'Bob' },
          ],
        },
      },
    ]);
    expect(validateUiTree(tree).ok).toBe(true);
  });

  it('accepts rowKey column reference', () => {
    expect(validateUiTree(validRoot([keyedTable([{ id: '1', name: 'Ada' }])])).ok).toBe(true);
  });

  it('rejects duplicate explicit keys', () => {
    const r = validateUiTree(
      validRoot([
        {
          type: 'Table',
          props: {
            caption: 'T',
            columns: [{ key: 'name', header: 'Name' }],
            rows: [
              { key: '1', name: 'Ada' },
              { key: '1', name: 'Bob' },
            ],
          },
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'DUPLICATE_KEY')).toBe(true);
  });

  it('rejects duplicate rowKey column values', () => {
    const r = validateUiTree(
      validRoot([
        keyedTable([
          { id: '1', name: 'Ada' },
          { id: '1', name: 'Bob' },
        ]),
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'DUPLICATE_KEY')).toBe(true);
  });

  it('rejects rowKey that is not a column', () => {
    const r = validateUiTree(
      validRoot([
        {
          type: 'Table',
          props: {
            caption: 'T',
            columns: [{ key: 'name', header: 'Name' }],
            rowKey: 'id',
            rows: [{ name: 'Ada' }],
          },
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'ROW_KEY')).toBe(true);
  });

  it('rejects mixed keyed/unkeyed rows when any key present', () => {
    const r = validateUiTree(
      validRoot([
        {
          type: 'Table',
          props: {
            caption: 'T',
            columns: [{ key: 'name', header: 'Name' }],
            rows: [{ key: '1', name: 'Ada' }, { name: 'Bob' }],
          },
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'ROW_KEY')).toBe(true);
  });
});

describe('protocol 1.1 — row-level patch ops', () => {
  const base = validRoot([
    keyedTable([
      { id: '1', name: 'Ada' },
      { id: '2', name: 'Bob' },
    ]),
  ]);

  it('replaceRow updates a single row', () => {
    const result = applyPatch(base, {
      ops: [
        {
          op: 'replaceRow',
          tableId: 'tbl',
          rowKey: '1',
          row: { id: '1', name: 'Ada Lovelace' },
        },
      ],
    });
    expect(result.ok).toBe(true);
    const rows = result.tree!.children![0]!.props['rows'] as Array<Record<string, unknown>>;
    expect(rows[0]!['name']).toBe('Ada Lovelace');
    expect(rows[1]!['name']).toBe('Bob');
  });

  it('insertRow inserts at index', () => {
    const result = applyPatch(base, {
      ops: [
        {
          op: 'insertRow',
          tableId: 'tbl',
          index: 1,
          row: { id: '1b', name: 'Grace' },
        },
      ],
    });
    expect(result.ok).toBe(true);
    const rows = result.tree!.children![0]!.props['rows'] as unknown[];
    expect(rows).toHaveLength(3);
  });

  it('removeRow removes by key', () => {
    const result = applyPatch(base, {
      ops: [{ op: 'removeRow', tableId: 'tbl', rowKey: '2' }],
    });
    expect(result.ok).toBe(true);
    const rows = result.tree!.children![0]!.props['rows'] as unknown[];
    expect(rows).toHaveLength(1);
  });

  it('rejects replaceRow with unknown key', () => {
    const result = applyPatch(base, {
      ops: [
        {
          op: 'replaceRow',
          tableId: 'tbl',
          rowKey: 'missing',
          row: { id: 'missing', name: 'X' },
        },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'ROW_KEY')).toBe(true);
  });

  it('rejects insertRow that duplicates a key', () => {
    const result = applyPatch(base, {
      ops: [
        {
          op: 'insertRow',
          tableId: 'tbl',
          index: 0,
          row: { id: '1', name: 'Dup' },
        },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'DUPLICATE_KEY')).toBe(true);
  });

  it('keeps classic replace/insert/remove ops valid', () => {
    const result = applyPatch(base, {
      ops: [
        {
          op: 'replace',
          id: 'tbl',
          node: keyedTable([{ id: '9', name: 'Zed' }]),
        },
      ],
    });
    expect(result.ok).toBe(true);
  });
});

describe('protocol 1.1 — backwards compatibility', () => {
  it('still lists all prior 1.0.0 component types', () => {
    for (const t of [
      'Box',
      'Stack',
      'HStack',
      'VStack',
      'Divider',
      'Card',
      'Text',
      'Heading',
      'Code',
      'TextInput',
      'NumberInput',
      'TextArea',
      'Select',
      'Checkbox',
      'Switch',
      'DateInput',
      'Button',
      'Form',
      'Table',
      'List',
      'Badge',
      'Banner',
      'Alert',
      'EmptyState',
      'Spinner',
      'Tabs',
      'Link',
    ] as const) {
      expect(COMPONENT_TYPES).toContain(t);
    }
  });

  it('accepts a 1.0.0-era tree fixture unchanged', () => {
    const fixture: UiNode = {
      id: 'root',
      type: 'Box',
      props: { padding: 'md' },
      children: [
        { type: 'Heading', props: { content: 'Hello', level: 1 } },
        {
          type: 'Form',
          props: { onSubmit: { action: 'save' } },
          children: [
            {
              type: 'TextInput',
              props: { name: 'email', label: 'Email', value: 'a@b.c' },
            },
            { type: 'Button', props: { label: 'Save', onClick: { action: 'save' } } },
          ],
        },
        {
          type: 'Table',
          props: {
            caption: 'Users',
            columns: [{ key: 'name', header: 'Name' }],
            rows: [{ name: 'Ada' }],
          },
        },
        { type: 'Link', props: { href: '/home', label: 'Home' } },
      ],
    };
    expect(validateUiTree(fixture).ok).toBe(true);
  });

  it('accepts host mount with protocolVersion 1.0.0', () => {
    const r = parseHostToAppEvent({
      type: 'mount',
      correlationId: cor,
      protocolVersion: '1.0.0',
      route: '/home',
    });
    expect(r.ok).toBe(true);
  });

  it('accepts host mount with protocolVersion 1.1.0', () => {
    const r = parseHostToAppEvent({
      type: 'mount',
      correlationId: cor,
      protocolVersion: UI_PROTOCOL_VERSION,
      route: '/home',
    });
    expect(r.ok).toBe(true);
  });

  it('1.0.0 patch messages with only classic ops still apply', () => {
    const tree = validRoot([{ id: 't1', type: 'Text', props: { content: 'old' } }]);
    const result = applyPatch(tree, {
      ops: [
        {
          op: 'replace',
          id: 't1',
          node: { id: 't1', type: 'Text', props: { content: 'new' } },
        },
      ],
    });
    expect(result.ok).toBe(true);
  });
});

describe('protocol 1.1 — hostile / negative extras', () => {
  it('rejects Grid with style prop', () => {
    const r = validateUiTree({
      type: 'Grid',
      props: { columns: 2, style: { display: 'grid' } },
      children: [text('x')],
    });
    expect(r.ok).toBe(false);
  });

  it('rejects Dialog with dangerouslySetInnerHTML', () => {
    const r = validateUiTree({
      type: 'Dialog',
      props: { title: 'X', open: true, dangerouslySetInnerHTML: { __html: '<b>' } },
      children: [text('y')],
    });
    expect(r.ok).toBe(false);
  });

  it('rejects Image data: URL disguised as artifact path', () => {
    expect(
      COMPONENT_PROPS_SCHEMAS.Image.safeParse({
        alt: 'x',
        source: { kind: 'artifact', digest: DIGEST, path: 'data:image/png;base64,xx' },
      }).success,
    ).toBe(false);
  });

  it('rejects prototype pollution keys on Grid', () => {
    const r = validateUiTree({
      type: 'Grid',
      props: { columns: 2, __proto__: { x: 1 } },
      children: [text('x')],
    });
    // Either rejected by schema or treated as unknown; must not be ok
    expect(r.ok).toBe(false);
  });

  it('rejects Field outside Form when child is a control', () => {
    const r = validateUiTree(
      box([
        {
          type: 'Field',
          props: { label: 'X' },
          children: [textInput('a', 'A')],
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'FORM_CONTEXT')).toBe(true);
  });

  it('rejects List with invalid role value', () => {
    expect(COMPONENT_PROPS_SCHEMAS.List.safeParse({ role: 'menu' }).success).toBe(false);
  });

  it('rejects ariaDescribedBy that is not a valid node id shape', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Box.safeParse({ ariaDescribedBy: '../hack' }).success).toBe(
      false,
    );
  });
});
