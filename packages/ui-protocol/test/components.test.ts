import { describe, expect, it } from 'vitest';
import { COMPONENT_PROPS_SCHEMAS, validateUiTree } from '../src/index.js';
import type { ComponentType } from '../src/index.js';
import { box, form, text, textInput, validRoot } from './helpers.js';

describe('component props — valid', () => {
  const cases: Array<{ type: ComponentType; props: Record<string, unknown> }> = [
    { type: 'Box', props: { padding: 'md', gap: 'sm' } },
    { type: 'Stack', props: { gap: 'lg', align: 'center', justify: 'between' } },
    { type: 'HStack', props: { gap: 'xs' } },
    { type: 'VStack', props: { justify: 'start' } },
    { type: 'Divider', props: { tone: 'neutral' } },
    { type: 'Card', props: { padding: 'md', tone: 'accent' } },
    { type: 'Text', props: { content: 'Hello', variant: 'muted', tone: 'neutral' } },
    { type: 'Heading', props: { content: 'Title', level: 2 } },
    { type: 'Code', props: { content: 'const x = 1' } },
    {
      type: 'TextInput',
      props: { name: 'email', label: 'Email', placeholder: 'you@example.com' },
    },
    { type: 'NumberInput', props: { name: 'qty', label: 'Qty', value: 1, min: 0, max: 10 } },
    { type: 'TextArea', props: { name: 'bio', label: 'Bio', rows: 4 } },
    {
      type: 'Select',
      props: {
        name: 'role',
        label: 'Role',
        options: [{ value: 'a', label: 'Admin' }],
      },
    },
    { type: 'Checkbox', props: { name: 'tos', label: 'Accept', checked: true } },
    { type: 'Switch', props: { name: 'dark', label: 'Dark mode' } },
    { type: 'DateInput', props: { name: 'dob', label: 'DOB', value: '2000-01-01' } },
    {
      type: 'Button',
      props: { label: 'Save', variant: 'primary', onClick: { action: 'save' } },
    },
    { type: 'Form', props: { onSubmit: { action: 'submit' } } },
    {
      type: 'Table',
      props: {
        caption: 'Users',
        columns: [{ key: 'name', header: 'Name' }],
        rows: [{ name: 'Ada' }],
      },
    },
    { type: 'List', props: { gap: 'sm' } },
    { type: 'Badge', props: { label: 'New', variant: 'accent' } },
    { type: 'Banner', props: { title: 'Notice', description: 'Heads up', tone: 'info' } },
    { type: 'Alert', props: { title: 'Error', tone: 'danger' } },
    { type: 'EmptyState', props: { title: 'Nothing here' } },
    { type: 'Spinner', props: { label: 'Loading', size: 'sm' } },
    {
      type: 'Tabs',
      props: {
        items: [{ id: 'one', label: 'One' }],
        activeId: 'one',
        onChange: { action: 'tab.change' },
      },
    },
    { type: 'Link', props: { href: '/apps/crm', label: 'CRM' } },
    { type: 'Grid', props: { columns: 3, gap: 'md' } },
    { type: 'Grid', props: { columns: { base: 1, md: 2, lg: 4 }, gap: 'sm' } },
    { type: 'Label', props: { content: 'Email', tone: 'neutral' } },
    { type: 'Field', props: { label: 'Title', description: 'Help', error: 'Required' } },
    {
      type: 'Dialog',
      props: { title: 'Confirm', open: true, onClose: { action: 'close' } },
    },
    {
      type: 'Image',
      props: {
        alt: 'Logo',
        width: 'md',
        source: {
          kind: 'artifact',
          digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          path: 'assets/logo.png',
        },
      },
    },
    {
      type: 'Image',
      props: {
        alt: 'Dot',
        source: { kind: 'data', mediaType: 'image/png', base64: 'iVBORw0KGgo=' },
      },
    },
    {
      type: 'Table',
      props: {
        caption: 'Keyed',
        columns: [{ key: 'id', header: 'Id' }],
        rowKey: 'id',
        rows: [{ id: 'r1' }, { id: 'r2' }],
      },
    },
    {
      type: 'Box',
      props: { role: 'main', ariaLabel: 'Main', padding: 'md' },
    },
  ];

  for (const c of cases) {
    it(`accepts valid ${c.type} props`, () => {
      expect(COMPONENT_PROPS_SCHEMAS[c.type].safeParse(c.props).success).toBe(true);
    });
  }

  it('accepts a composed valid tree', () => {
    const tree = validRoot([
      text('Welcome'),
      form([textInput('name', 'Name')], 'save'),
      { type: 'Button', props: { label: 'Go', onClick: { action: 'go' } } },
    ]);
    expect(validateUiTree(tree).ok).toBe(true);
  });
});

describe('component props — invalid', () => {
  it('rejects raw CSS-like gap numbers on Stack', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Stack.safeParse({ gap: 16 }).success).toBe(false);
  });

  it('rejects hex colors on Text tone', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Text.safeParse({ content: 'x', tone: '#ff0000' }).success).toBe(
      false,
    );
  });

  it('rejects Button without label', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Button.safeParse({}).success).toBe(false);
    const r = validateUiTree(box([{ type: 'Button', props: {} }]));
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'A11Y_LABEL')).toBe(true);
  });

  it('rejects TextInput without label', () => {
    const r = validateUiTree(form([{ type: 'TextInput', props: { name: 'x' } }]));
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'A11Y_LABEL')).toBe(true);
  });

  it('rejects Table without caption', () => {
    const r = validateUiTree(
      box([
        {
          type: 'Table',
          props: { columns: [{ key: 'a', header: 'A' }], rows: [] },
        },
      ]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'A11Y_CAPTION')).toBe(true);
  });

  it('rejects Select without options', () => {
    expect(
      COMPONENT_PROPS_SCHEMAS.Select.safeParse({ name: 's', label: 'S', options: [] }).success,
    ).toBe(false);
  });

  it('rejects DateInput with non-ISO value', () => {
    expect(
      COMPONENT_PROPS_SCHEMAS.DateInput.safeParse({
        name: 'd',
        label: 'D',
        value: '01/01/2000',
      }).success,
    ).toBe(false);
  });

  it('rejects Heading level outside 1-6', () => {
    expect(COMPONENT_PROPS_SCHEMAS.Heading.safeParse({ content: 'H', level: 7 }).success).toBe(
      false,
    );
  });

  it('rejects leaf components with children', () => {
    const r = validateUiTree(
      box([{ type: 'Text', props: { content: 'x' }, children: [text('y')] }]),
    );
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'LEAF_CHILDREN')).toBe(true);
  });

  it('rejects form controls outside Form', () => {
    const r = validateUiTree(box([textInput('n', 'Name')]));
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'FORM_CONTEXT')).toBe(true);
  });
});
