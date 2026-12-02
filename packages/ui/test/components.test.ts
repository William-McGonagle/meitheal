import { describe, expect, it } from 'vitest';
import { validateUiTree } from '@meitheal/ui-protocol';
import {
  Alert,
  Badge,
  Banner,
  Box,
  Button,
  Card,
  Checkbox,
  Code,
  DateInput,
  Divider,
  EmptyState,
  Field,
  Form,
  Heading,
  HStack,
  Input,
  Label,
  Link,
  List,
  NumberInput,
  Select,
  Spinner,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  TextArea,
  TextInput,
  VStack,
  action,
} from '../src/index.js';
import { z } from 'zod';
import type { UiNode } from '@meitheal/ui-protocol';

function expectValid(node: UiNode, declared?: readonly string[]) {
  const result =
    declared !== undefined
      ? validateUiTree(node, {
          declaredActions: new Set(declared),
          skipSerializedSize: true,
        })
      : validateUiTree(node, { skipSerializedSize: true });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
}

describe('layout components', () => {
  it('Box', () => {
    expectValid(Box({ id: 'b1', padding: 'md', gap: 'sm', children: Text({ content: 'Hi' }) }));
  });
  it('Stack', () => {
    expectValid(Stack({ gap: 'lg', align: 'center', children: [Text({ content: 'A' })] }));
  });
  it('HStack', () => {
    expectValid(HStack({ justify: 'between', children: Text({ content: 'H' }) }));
  });
  it('VStack', () => {
    expectValid(VStack({ children: [Text({ content: 'V' })] }));
  });
  it('Card', () => {
    expectValid(
      Card({ tone: 'accent', padding: 'md', children: Heading({ content: 'T', level: 2 }) }),
    );
  });
  it('List keyed', () => {
    expectValid(
      List({
        id: 'list',
        children: [Text({ id: 'r1', content: 'one' }), Text({ id: 'r2', content: 'two' })],
      }),
    );
  });
  it('Divider', () => {
    expectValid(Box({ children: [Divider({ tone: 'neutral' }), Text({ content: 'x' })] }));
  });
});

describe('text components', () => {
  it('Text variants', () => {
    expectValid(Text({ content: 'Body', variant: 'body', tone: 'info' }));
    expectValid(Text({ content: 'Cap', variant: 'caption' }));
    expectValid(Text({ content: 'Lab', variant: 'label' }));
    expectValid(Text({ content: 'Mut', variant: 'muted' }));
  });
  it('Heading levels', () => {
    for (const level of [1, 2, 3, 4, 5, 6] as const) {
      expectValid(Heading({ content: `H${level}`, level }));
    }
  });
  it('Code', () => {
    expectValid(Code({ content: 'const x = 1' }));
  });
  it('Label emits first-class Label component', () => {
    const node = Label({ content: 'Email' });
    expect(node.type).toBe('Label');
    expect(node.props['content']).toBe('Email');
    expectValid(node);
  });
});

describe('inputs inside Form', () => {
  const save = action('save', z.object({}).optional());

  it('TextInput / Input', () => {
    expectValid(
      Form({
        onSubmit: save,
        children: [
          TextInput({ name: 'email', label: 'Email', value: 'a@b.c' }),
          Input({ name: 'name', label: 'Name', required: true }),
        ],
      }),
      ['save'],
    );
  });
  it('NumberInput', () => {
    expectValid(
      Form({ children: NumberInput({ name: 'qty', label: 'Qty', value: 2, min: 0, max: 10 }) }),
    );
  });
  it('TextArea', () => {
    expectValid(
      Form({ children: TextArea({ name: 'bio', label: 'Bio', rows: 4, placeholder: 'notes' }) }),
    );
  });
  it('Select', () => {
    expectValid(
      Form({
        children: Select({
          name: 'role',
          label: 'Role',
          options: [
            { value: 'a', label: 'Admin' },
            { value: 'u', label: 'User' },
          ],
          value: 'u',
        }),
      }),
    );
  });
  it('Checkbox', () => {
    expectValid(Form({ children: Checkbox({ name: 'tos', label: 'Accept', checked: true }) }));
  });
  it('Switch', () => {
    expectValid(Form({ children: Switch({ name: 'on', label: 'Enabled' }) }));
  });
  it('DateInput', () => {
    expectValid(Form({ children: DateInput({ name: 'dob', label: 'DOB', value: '2000-01-01' }) }));
  });
});

describe('interactive / feedback / data', () => {
  const click = action('click', z.undefined());
  const submit = action(
    'submit',
    z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  );
  const tab = action('tab.change', z.object({ id: z.string() }));

  it('Button', () => {
    expectValid(Button({ label: 'Go', variant: 'primary', size: 'md', onClick: click }), ['click']);
  });
  it('Form with first-class Field', () => {
    const node = Form({
      id: 'f1',
      onSubmit: submit,
      children: Field({
        id: 'fld',
        label: 'Title',
        children: TextInput({ name: 'title', label: 'Title' }),
      }),
    });
    expect(node.children![0]!.type).toBe('Field');
    expectValid(node, ['submit']);
  });
  it('Tabs', () => {
    expectValid(
      Tabs({
        items: [
          { id: 'a', label: 'One' },
          { id: 'b', label: 'Two' },
        ],
        activeId: 'a',
        onChange: tab,
        children: [Text({ id: 'p1', content: 'panel' })],
      }),
      ['tab.change'],
    );
  });
  it('Link internal', () => {
    expectValid(Link({ href: '/customers', label: 'Customers' }));
  });
  it('Badge Banner Alert EmptyState Spinner', () => {
    expectValid(
      Box({
        children: [
          Badge({ label: 'New', variant: 'accent' }),
          Banner({ title: 'Note', description: 'Hello', tone: 'info' }),
          Alert({ title: 'Warn', tone: 'warning' }),
          EmptyState({ title: 'None' }),
          Spinner({ label: 'Loading', size: 'sm' }),
        ],
      }),
    );
  });
  it('Table', () => {
    expectValid(
      Table({
        id: 't1',
        caption: 'Users',
        columns: [
          { key: 'name', header: 'Name' },
          { key: 'age', header: 'Age' },
        ],
        rows: [
          { key: 'u1', name: 'Ada', age: 36 },
          { key: 'u2', name: 'Bob', age: 41 },
        ],
      }),
    );
  });
});

describe('determinism', () => {
  it('same props yield equal JSON', () => {
    const a = Card({
      padding: 'md',
      children: [Heading({ content: 'X', level: 3 }), Text({ content: 'Y' })],
    });
    const b = Card({
      padding: 'md',
      children: [Heading({ content: 'X', level: 3 }), Text({ content: 'Y' })],
    });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
