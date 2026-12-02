import { describe, expect, it } from 'vitest';
import { COMPONENT_TYPES, validateUiTree } from '@meitheal/ui-protocol';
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
  Dialog,
  Divider,
  EmptyState,
  Field,
  Form,
  Grid,
  Heading,
  HStack,
  Image,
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
} from '../src/index.js';

const DIGEST = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;

/** One valid instance per protocol component type. */
const FIXTURES: Record<(typeof COMPONENT_TYPES)[number], () => ReturnType<typeof Box>> = {
  Box: () => Box({ children: Text({ content: 'x' }) }),
  Stack: () => Stack({ children: Text({ content: 'x' }) }),
  HStack: () => HStack({ children: Text({ content: 'x' }) }),
  VStack: () => VStack({ children: Text({ content: 'x' }) }),
  Grid: () => Grid({ columns: 2, children: [Text({ content: 'a' }), Text({ content: 'b' })] }),
  Divider: () => Box({ children: [Divider({}), Text({ content: 'x' })] }),
  Card: () => Card({ children: Text({ content: 'x' }) }),
  Text: () => Text({ content: 'hello' }),
  Heading: () => Heading({ content: 'Title', level: 2 }),
  Code: () => Code({ content: 'code' }),
  Label: () => Label({ content: 'Label' }),
  Field: () =>
    Form({
      children: Field({
        label: 'F',
        children: TextInput({ name: 'f', label: 'F' }),
      }),
    }),
  TextInput: () => Form({ children: TextInput({ name: 'a', label: 'A' }) }),
  NumberInput: () => Form({ children: NumberInput({ name: 'n', label: 'N', value: 1 }) }),
  TextArea: () => Form({ children: TextArea({ name: 't', label: 'T' }) }),
  Select: () =>
    Form({
      children: Select({
        name: 's',
        label: 'S',
        options: [{ value: '1', label: 'One' }],
      }),
    }),
  Checkbox: () => Form({ children: Checkbox({ name: 'c', label: 'C' }) }),
  Switch: () => Form({ children: Switch({ name: 'w', label: 'W' }) }),
  DateInput: () => Form({ children: DateInput({ name: 'd', label: 'D', value: '2020-01-01' }) }),
  Button: () => Button({ label: 'Go' }),
  Form: () => Form({ children: Text({ content: 'inside' }) }),
  Table: () =>
    Table({
      caption: 'Cap',
      columns: [{ key: 'k', header: 'K' }],
      rows: [{ k: 'v' }],
    }),
  List: () => List({ children: [Text({ id: 'i1', content: 'item' })] }),
  Badge: () => Badge({ label: 'B' }),
  Banner: () => Banner({ title: 'Ban' }),
  Alert: () => Alert({ title: 'Al' }),
  EmptyState: () => EmptyState({ title: 'Empty' }),
  Spinner: () => Spinner({ label: 'Wait' }),
  Tabs: () =>
    Tabs({
      items: [{ id: 't1', label: 'Tab' }],
      children: Text({ content: 'panel' }),
    }),
  Dialog: () => Dialog({ title: 'D', open: false, children: Text({ content: 'body' }) }),
  Image: () =>
    Image({
      alt: 'Logo',
      source: { kind: 'artifact', digest: DIGEST, path: 'assets/logo.png' },
    }),
  Link: () => Link({ href: '/x', label: 'X' }),
};

describe('protocol component matrix', () => {
  for (const type of COMPONENT_TYPES) {
    it(`emits valid ${type}`, () => {
      const node = FIXTURES[type]();
      const result = validateUiTree(node, { skipSerializedSize: true });
      expect(result.ok, `${type}: ${JSON.stringify(result.diagnostics)}`).toBe(true);
    });
  }
});
