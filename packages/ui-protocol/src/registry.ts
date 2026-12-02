import {
  COMPONENT_TYPES,
  FORM_CONTROL_TYPES,
  LAYOUT_TYPES,
  LEAF_TYPES,
  type ComponentType,
} from './components.js';

export type PropValueType =
  'string' | 'number' | 'boolean' | 'actionRef' | 'string[]' | 'enum' | 'object' | 'array';

export interface PropDescriptor {
  readonly name: string;
  readonly type: PropValueType;
  readonly required: boolean;
  readonly enumValues?: readonly string[];
  readonly default?: string | number | boolean;
  readonly description: string;
}

export type ChildrenPolicy =
  'none' | 'any' | 'layout' | 'list-items' | 'tab-panels' | 'field-control' | 'dialog';

export interface ComponentDescriptor {
  readonly name: ComponentType;
  readonly category: 'layout' | 'text' | 'input' | 'feedback' | 'navigation' | 'data' | 'form';
  readonly props: readonly PropDescriptor[];
  readonly children: ChildrenPolicy;
  /** Semantic a11y requirements enforced by validateUiTree (not raw aria-* attrs). */
  readonly a11y: {
    readonly requiresLabel: boolean;
    readonly requiresCaption: boolean;
    readonly description?: string;
  };
  readonly isFormControl: boolean;
  readonly isLeaf: boolean;
}

function prop(
  name: string,
  type: PropValueType,
  required: boolean,
  description: string,
  extra?: { enumValues?: readonly string[]; default?: string | number | boolean },
): PropDescriptor {
  const d: PropDescriptor = { name, type, required, description };
  if (extra?.enumValues !== undefined)
    (d as { enumValues: readonly string[] }).enumValues = extra.enumValues;
  if (extra?.default !== undefined)
    (d as { default: string | number | boolean }).default = extra.default;
  return d;
}

const gapEnum = ['none', 'xs', 'sm', 'md', 'lg', 'xl'] as const;
const toneEnum = ['neutral', 'accent', 'success', 'warning', 'danger', 'info'] as const;
const sizeEnum = ['sm', 'md', 'lg'] as const;
const alignEnum = ['start', 'center', 'end', 'stretch'] as const;
const justifyEnum = ['start', 'center', 'end', 'between'] as const;
const maxWidthEnum = ['sm', 'md', 'lg', 'xl', 'full'] as const;
const densityEnum = ['compact', 'normal'] as const;
const roleEnum = [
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

const layoutA11yProps: readonly PropDescriptor[] = [
  prop('role', 'enum', false, 'Closed semantic role for the host renderer', {
    enumValues: roleEnum,
  }),
  prop('ariaLabel', 'string', false, 'Accessible name (plain text, protocol length limits)'),
  prop(
    'ariaDescribedBy',
    'string',
    false,
    'Node id of a describing node; must exist elsewhere in the tree',
  ),
];

const DESCRIPTORS: ComponentDescriptor[] = [
  {
    name: 'Box',
    category: 'layout',
    props: [
      prop('padding', 'enum', false, 'Inner spacing token', { enumValues: gapEnum }),
      prop('gap', 'enum', false, 'Child gap token', { enumValues: gapEnum }),
      prop('maxWidth', 'enum', false, 'Content max-width token', { enumValues: maxWidthEnum }),
      ...layoutA11yProps,
    ],
    children: 'any',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: false,
  },
  {
    name: 'Stack',
    category: 'layout',
    props: [
      prop('gap', 'enum', false, 'Child gap', { enumValues: gapEnum, default: 'md' }),
      prop('align', 'enum', false, 'Cross-axis align', { enumValues: alignEnum }),
      prop('justify', 'enum', false, 'Main-axis justify', { enumValues: justifyEnum }),
      prop('maxWidth', 'enum', false, 'Content max-width token', { enumValues: maxWidthEnum }),
      ...layoutA11yProps,
    ],
    children: 'any',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: false,
  },
  {
    name: 'HStack',
    category: 'layout',
    props: [
      prop('gap', 'enum', false, 'Child gap', { enumValues: gapEnum, default: 'md' }),
      prop('align', 'enum', false, 'Cross-axis align', { enumValues: alignEnum }),
      prop('justify', 'enum', false, 'Main-axis justify', { enumValues: justifyEnum }),
      prop('maxWidth', 'enum', false, 'Content max-width token', { enumValues: maxWidthEnum }),
      ...layoutA11yProps,
    ],
    children: 'any',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: false,
  },
  {
    name: 'VStack',
    category: 'layout',
    props: [
      prop('gap', 'enum', false, 'Child gap', { enumValues: gapEnum, default: 'md' }),
      prop('align', 'enum', false, 'Cross-axis align', { enumValues: alignEnum }),
      prop('justify', 'enum', false, 'Main-axis justify', { enumValues: justifyEnum }),
      prop('maxWidth', 'enum', false, 'Content max-width token', { enumValues: maxWidthEnum }),
      ...layoutA11yProps,
    ],
    children: 'any',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: false,
  },
  {
    name: 'Grid',
    category: 'layout',
    props: [
      prop('columns', 'object', true, 'Column count token 1-12 or responsive token set'),
      prop('gap', 'enum', false, 'Grid gap token', { enumValues: gapEnum }),
      prop('maxWidth', 'enum', false, 'Content max-width token', { enumValues: maxWidthEnum }),
      ...layoutA11yProps,
    ],
    children: 'any',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: false,
  },
  {
    name: 'Divider',
    category: 'layout',
    props: [prop('tone', 'enum', false, 'Divider tone', { enumValues: toneEnum })],
    children: 'none',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'Card',
    category: 'layout',
    props: [
      prop('padding', 'enum', false, 'Card padding', { enumValues: gapEnum }),
      prop('tone', 'enum', false, 'Card tone', { enumValues: toneEnum }),
      prop('maxWidth', 'enum', false, 'Content max-width token', { enumValues: maxWidthEnum }),
      ...layoutA11yProps,
    ],
    children: 'any',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: false,
  },
  {
    name: 'Text',
    category: 'text',
    props: [
      prop('content', 'string', true, 'Plain text content'),
      prop('variant', 'enum', false, 'Text variant', {
        enumValues: ['body', 'caption', 'label', 'muted'],
      }),
      prop('tone', 'enum', false, 'Text tone', { enumValues: toneEnum }),
    ],
    children: 'none',
    a11y: {
      requiresLabel: false,
      requiresCaption: false,
      description: 'Content is plain text only',
    },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'Heading',
    category: 'text',
    props: [
      prop('content', 'string', true, 'Plain heading text'),
      prop('level', 'enum', false, 'Heading level 1-6', {
        enumValues: ['1', '2', '3', '4', '5', '6'],
        default: 2,
      }),
    ],
    children: 'none',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'Code',
    category: 'text',
    props: [prop('content', 'string', true, 'Plain code text')],
    children: 'none',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'Label',
    category: 'text',
    props: [
      prop('content', 'string', true, 'Visible label text'),
      prop('tone', 'enum', false, 'Label tone', { enumValues: toneEnum }),
    ],
    children: 'none',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'Field',
    category: 'form',
    props: [
      prop('label', 'string', true, 'Field label'),
      prop('description', 'string', false, 'Helper description'),
      prop('error', 'string', false, 'Validation error text'),
    ],
    children: 'field-control',
    a11y: {
      requiresLabel: true,
      requiresCaption: false,
      description: 'Exactly one form-control child required',
    },
    isFormControl: false,
    isLeaf: false,
  },
  {
    name: 'TextInput',
    category: 'input',
    props: [
      prop('name', 'string', true, 'Form field name'),
      prop('label', 'string', true, 'Accessible label'),
      prop('description', 'string', false, 'Helper text'),
      prop('placeholder', 'string', false, 'Placeholder'),
      prop('value', 'string', false, 'Current value'),
      prop('disabled', 'boolean', false, 'Disabled state'),
      prop('required', 'boolean', false, 'Required field'),
    ],
    children: 'none',
    a11y: { requiresLabel: true, requiresCaption: false },
    isFormControl: true,
    isLeaf: true,
  },
  {
    name: 'NumberInput',
    category: 'input',
    props: [
      prop('name', 'string', true, 'Form field name'),
      prop('label', 'string', true, 'Accessible label'),
      prop('description', 'string', false, 'Helper text'),
      prop('value', 'number', false, 'Current value'),
      prop('min', 'number', false, 'Minimum'),
      prop('max', 'number', false, 'Maximum'),
      prop('step', 'number', false, 'Step'),
      prop('disabled', 'boolean', false, 'Disabled state'),
      prop('required', 'boolean', false, 'Required field'),
    ],
    children: 'none',
    a11y: { requiresLabel: true, requiresCaption: false },
    isFormControl: true,
    isLeaf: true,
  },
  {
    name: 'TextArea',
    category: 'input',
    props: [
      prop('name', 'string', true, 'Form field name'),
      prop('label', 'string', true, 'Accessible label'),
      prop('description', 'string', false, 'Helper text'),
      prop('placeholder', 'string', false, 'Placeholder'),
      prop('value', 'string', false, 'Current value'),
      prop('rows', 'number', false, 'Visible rows'),
      prop('disabled', 'boolean', false, 'Disabled state'),
      prop('required', 'boolean', false, 'Required field'),
    ],
    children: 'none',
    a11y: { requiresLabel: true, requiresCaption: false },
    isFormControl: true,
    isLeaf: true,
  },
  {
    name: 'Select',
    category: 'input',
    props: [
      prop('name', 'string', true, 'Form field name'),
      prop('label', 'string', true, 'Accessible label'),
      prop('description', 'string', false, 'Helper text'),
      prop('options', 'array', true, 'Select options'),
      prop('value', 'string', false, 'Selected value'),
      prop('disabled', 'boolean', false, 'Disabled state'),
      prop('required', 'boolean', false, 'Required field'),
    ],
    children: 'none',
    a11y: { requiresLabel: true, requiresCaption: false },
    isFormControl: true,
    isLeaf: true,
  },
  {
    name: 'Checkbox',
    category: 'input',
    props: [
      prop('name', 'string', true, 'Form field name'),
      prop('label', 'string', true, 'Accessible label'),
      prop('description', 'string', false, 'Helper text'),
      prop('checked', 'boolean', false, 'Checked state'),
      prop('disabled', 'boolean', false, 'Disabled state'),
    ],
    children: 'none',
    a11y: { requiresLabel: true, requiresCaption: false },
    isFormControl: true,
    isLeaf: true,
  },
  {
    name: 'Switch',
    category: 'input',
    props: [
      prop('name', 'string', true, 'Form field name'),
      prop('label', 'string', true, 'Accessible label'),
      prop('description', 'string', false, 'Helper text'),
      prop('checked', 'boolean', false, 'Checked state'),
      prop('disabled', 'boolean', false, 'Disabled state'),
    ],
    children: 'none',
    a11y: { requiresLabel: true, requiresCaption: false },
    isFormControl: true,
    isLeaf: true,
  },
  {
    name: 'DateInput',
    category: 'input',
    props: [
      prop('name', 'string', true, 'Form field name'),
      prop('label', 'string', true, 'Accessible label'),
      prop('description', 'string', false, 'Helper text'),
      prop('value', 'string', false, 'ISO date YYYY-MM-DD'),
      prop('disabled', 'boolean', false, 'Disabled state'),
      prop('required', 'boolean', false, 'Required field'),
    ],
    children: 'none',
    a11y: { requiresLabel: true, requiresCaption: false },
    isFormControl: true,
    isLeaf: true,
  },
  {
    name: 'Button',
    category: 'form',
    props: [
      prop('label', 'string', true, 'Accessible button label'),
      prop('variant', 'enum', false, 'Button variant', {
        enumValues: ['primary', 'secondary', 'ghost', 'danger'],
      }),
      prop('size', 'enum', false, 'Button size', { enumValues: sizeEnum }),
      prop('disabled', 'boolean', false, 'Disabled state'),
      prop('onClick', 'actionRef', false, 'Named action reference'),
    ],
    children: 'none',
    a11y: { requiresLabel: true, requiresCaption: false },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'Form',
    category: 'form',
    props: [prop('onSubmit', 'actionRef', false, 'Submit action')],
    children: 'any',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: false,
  },
  {
    name: 'Table',
    category: 'data',
    props: [
      prop('caption', 'string', true, 'Accessible table caption'),
      prop('columns', 'array', true, 'Column definitions'),
      prop('rows', 'array', true, 'Row data objects (scalar or rich cell kinds)'),
      prop(
        'rowKey',
        'string',
        false,
        'Column key used as stable row identity (alternative: rows[].key)',
      ),
      prop('density', 'enum', false, 'Table density', { enumValues: densityEnum }),
    ],
    children: 'none',
    a11y: { requiresLabel: false, requiresCaption: true },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'List',
    category: 'layout',
    props: [prop('gap', 'enum', false, 'Item gap', { enumValues: gapEnum }), ...layoutA11yProps],
    children: 'list-items',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: false,
  },
  {
    name: 'Badge',
    category: 'feedback',
    props: [
      prop('label', 'string', true, 'Badge text'),
      prop('variant', 'enum', false, 'Badge variant', {
        enumValues: ['neutral', 'accent', 'success', 'warning', 'danger', 'info'],
      }),
    ],
    children: 'none',
    a11y: { requiresLabel: true, requiresCaption: false },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'Banner',
    category: 'feedback',
    props: [
      prop('title', 'string', true, 'Banner title'),
      prop('description', 'string', false, 'Banner body'),
      prop('tone', 'enum', false, 'Banner tone', { enumValues: toneEnum }),
    ],
    children: 'none',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'Alert',
    category: 'feedback',
    props: [
      prop('title', 'string', true, 'Alert title'),
      prop('description', 'string', false, 'Alert body'),
      prop('tone', 'enum', false, 'Alert tone', { enumValues: toneEnum }),
    ],
    children: 'none',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'EmptyState',
    category: 'feedback',
    props: [
      prop('title', 'string', true, 'Empty state title'),
      prop('description', 'string', false, 'Empty state body'),
      prop('actions', 'array', false, 'Optional CTA buttons (label + actionRef)'),
    ],
    children: 'none',
    a11y: { requiresLabel: false, requiresCaption: false },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'Spinner',
    category: 'feedback',
    props: [
      prop('label', 'string', true, 'Accessible loading label'),
      prop('size', 'enum', false, 'Spinner size', { enumValues: sizeEnum }),
    ],
    children: 'none',
    a11y: { requiresLabel: true, requiresCaption: false },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'Tabs',
    category: 'navigation',
    props: [
      prop('items', 'array', true, 'Tab item descriptors'),
      prop('activeId', 'string', false, 'Active tab id'),
      prop('onChange', 'actionRef', false, 'Tab change action'),
    ],
    children: 'tab-panels',
    a11y: {
      requiresLabel: false,
      requiresCaption: false,
      description: 'Each item requires a label',
    },
    isFormControl: false,
    isLeaf: false,
  },
  {
    name: 'Dialog',
    category: 'feedback',
    props: [
      prop('title', 'string', true, 'Dialog title'),
      prop('open', 'boolean', true, 'Open state (host-owned; driven by app state)'),
      prop('onClose', 'actionRef', false, 'Dismiss action (Escape / close control)'),
    ],
    children: 'dialog',
    a11y: {
      requiresLabel: false,
      requiresCaption: false,
      description:
        'Host owns focus trap, initial focus, and focus-return; guest never touches DOM focus APIs',
    },
    isFormControl: false,
    isLeaf: false,
  },
  {
    name: 'Image',
    category: 'feedback',
    props: [
      prop('source', 'object', true, 'Allowlisted artifact or data source (never URLs)'),
      prop('alt', 'string', true, 'Required alternative text'),
      prop('width', 'enum', false, 'Width size token', { enumValues: sizeEnum }),
      prop('height', 'enum', false, 'Height size token', { enumValues: sizeEnum }),
    ],
    children: 'none',
    a11y: {
      requiresLabel: false,
      requiresCaption: false,
      description: 'alt is required; sources are artifact digest+path or allowlisted base64 only',
    },
    isFormControl: false,
    isLeaf: true,
  },
  {
    name: 'Link',
    category: 'navigation',
    props: [
      prop('href', 'string', true, 'Internal route or allow-listed https URL'),
      prop('label', 'string', true, 'Accessible link text'),
      prop('external', 'boolean', false, 'Marks external https link (host must allow)'),
    ],
    children: 'none',
    a11y: { requiresLabel: true, requiresCaption: false },
    isFormControl: false,
    isLeaf: true,
  },
];

/** Single source of truth for renderers, docs, typegen and tests. */
export const COMPONENT_REGISTRY: Readonly<Record<ComponentType, ComponentDescriptor>> =
  Object.fromEntries(DESCRIPTORS.map((d) => [d.name, d])) as Record<
    ComponentType,
    ComponentDescriptor
  >;

export const COMPONENT_REGISTRY_LIST: readonly ComponentDescriptor[] = DESCRIPTORS;

/** Assert registry covers every component type exactly once. */
export function assertRegistryComplete(): void {
  const names = new Set(DESCRIPTORS.map((d) => d.name));
  for (const t of COMPONENT_TYPES) {
    if (!names.has(t)) throw new Error(`COMPONENT_REGISTRY missing ${t}`);
    const d = COMPONENT_REGISTRY[t];
    if (d.isFormControl !== FORM_CONTROL_TYPES.has(t)) {
      throw new Error(`isFormControl mismatch for ${t}`);
    }
    if (d.isLeaf !== LEAF_TYPES.has(t)) {
      throw new Error(`isLeaf mismatch for ${t}`);
    }
    if (LAYOUT_TYPES.has(t)) {
      const propNames = new Set(d.props.map((p) => p.name));
      if (
        !propNames.has('role') ||
        !propNames.has('ariaLabel') ||
        !propNames.has('ariaDescribedBy')
      ) {
        throw new Error(`layout a11y props missing on ${t}`);
      }
    }
  }
  if (DESCRIPTORS.length !== COMPONENT_TYPES.length) {
    throw new Error('COMPONENT_REGISTRY has duplicate or extra entries');
  }
}
