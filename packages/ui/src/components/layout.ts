import type {
  AlignToken,
  GapToken,
  GridColumns,
  JustifyToken,
  MaxWidthToken,
  ToneToken,
  UiNode,
} from '@meitheal/ui-protocol';
import {
  assertAuthoringKeys,
  buildComponent,
  LAYOUT_A11Y_KEYS,
  normalizeChildren,
  pickDefined,
  pickLayoutA11y,
  type ChildInput,
  type LayoutA11yProps,
} from './shared.js';

export interface BoxProps extends LayoutA11yProps {
  readonly id?: string;
  readonly padding?: GapToken;
  readonly gap?: GapToken;
  readonly maxWidth?: MaxWidthToken;
  readonly children?: ChildInput;
}

/** Layout container with optional padding/gap tokens. */
export function Box(props: BoxProps): UiNode {
  assertAuthoringKeys(props, ['padding', 'gap', 'maxWidth', ...LAYOUT_A11Y_KEYS], 'Box', [
    'children',
  ]);
  const children = normalizeChildren(props.children, 'Box');
  return buildComponent(
    'Box',
    pickDefined({
      padding: props.padding,
      gap: props.gap,
      maxWidth: props.maxWidth,
      ...pickLayoutA11y(props),
    }),
    {
      ...(props.id !== undefined ? { id: props.id } : {}),
      ...(children !== undefined ? { children } : {}),
    },
  );
}

export interface StackProps extends LayoutA11yProps {
  readonly id?: string;
  readonly gap?: GapToken;
  readonly align?: AlignToken;
  readonly justify?: JustifyToken;
  readonly maxWidth?: MaxWidthToken;
  readonly children?: ChildInput;
}

/** Flexible stack layout (host maps direction). Prefer HStack/VStack when orientation matters. */
export function Stack(props: StackProps): UiNode {
  assertAuthoringKeys(
    props,
    ['gap', 'align', 'justify', 'maxWidth', ...LAYOUT_A11Y_KEYS],
    'Stack',
    ['children'],
  );
  const children = normalizeChildren(props.children, 'Stack');
  return buildComponent(
    'Stack',
    pickDefined({
      gap: props.gap,
      align: props.align,
      justify: props.justify,
      maxWidth: props.maxWidth,
      ...pickLayoutA11y(props),
    }),
    {
      ...(props.id !== undefined ? { id: props.id } : {}),
      ...(children !== undefined ? { children } : {}),
    },
  );
}

/** Horizontal stack. */
export function HStack(props: StackProps): UiNode {
  assertAuthoringKeys(
    props,
    ['gap', 'align', 'justify', 'maxWidth', ...LAYOUT_A11Y_KEYS],
    'HStack',
    ['children'],
  );
  const children = normalizeChildren(props.children, 'HStack');
  return buildComponent(
    'HStack',
    pickDefined({
      gap: props.gap,
      align: props.align,
      justify: props.justify,
      maxWidth: props.maxWidth,
      ...pickLayoutA11y(props),
    }),
    {
      ...(props.id !== undefined ? { id: props.id } : {}),
      ...(children !== undefined ? { children } : {}),
    },
  );
}

/** Vertical stack. */
export function VStack(props: StackProps): UiNode {
  assertAuthoringKeys(
    props,
    ['gap', 'align', 'justify', 'maxWidth', ...LAYOUT_A11Y_KEYS],
    'VStack',
    ['children'],
  );
  const children = normalizeChildren(props.children, 'VStack');
  return buildComponent(
    'VStack',
    pickDefined({
      gap: props.gap,
      align: props.align,
      justify: props.justify,
      maxWidth: props.maxWidth,
      ...pickLayoutA11y(props),
    }),
    {
      ...(props.id !== undefined ? { id: props.id } : {}),
      ...(children !== undefined ? { children } : {}),
    },
  );
}

export interface GridProps extends LayoutA11yProps {
  readonly id?: string;
  /** Column count token 1–12, or responsive `{ base, sm, md, lg }` token set. */
  readonly columns: GridColumns;
  readonly gap?: GapToken;
  readonly maxWidth?: MaxWidthToken;
  readonly children?: ChildInput;
}

/** Token-based CSS-grid-like layout (host maps tokens; no raw CSS). */
export function Grid(props: GridProps): UiNode {
  assertAuthoringKeys(props, ['columns', 'gap', 'maxWidth', ...LAYOUT_A11Y_KEYS], 'Grid', [
    'children',
  ]);
  const children = normalizeChildren(props.children, 'Grid');
  return buildComponent(
    'Grid',
    pickDefined({
      columns: props.columns,
      gap: props.gap,
      maxWidth: props.maxWidth,
      ...pickLayoutA11y(props),
    }),
    {
      ...(props.id !== undefined ? { id: props.id } : {}),
      ...(children !== undefined ? { children } : {}),
    },
  );
}

export interface CardProps extends LayoutA11yProps {
  readonly id?: string;
  readonly padding?: GapToken;
  readonly tone?: ToneToken;
  readonly maxWidth?: MaxWidthToken;
  readonly children?: ChildInput;
}

/** Card surface container. */
export function Card(props: CardProps): UiNode {
  assertAuthoringKeys(props, ['padding', 'tone', 'maxWidth', ...LAYOUT_A11Y_KEYS], 'Card', [
    'children',
  ]);
  const children = normalizeChildren(props.children, 'Card');
  return buildComponent(
    'Card',
    pickDefined({
      padding: props.padding,
      tone: props.tone,
      maxWidth: props.maxWidth,
      ...pickLayoutA11y(props),
    }),
    {
      ...(props.id !== undefined ? { id: props.id } : {}),
      ...(children !== undefined ? { children } : {}),
    },
  );
}

export interface ListProps extends LayoutA11yProps {
  readonly id?: string;
  readonly gap?: GapToken;
  readonly children?: ChildInput;
}

/** Keyed list container; give each child a stable `id` for minimal patches. */
export function List(props: ListProps): UiNode {
  assertAuthoringKeys(props, ['gap', ...LAYOUT_A11Y_KEYS], 'List', ['children']);
  const children = normalizeChildren(props.children, 'List');
  return buildComponent(
    'List',
    pickDefined({
      gap: props.gap,
      ...pickLayoutA11y(props),
    }),
    {
      ...(props.id !== undefined ? { id: props.id } : {}),
      ...(children !== undefined ? { children } : {}),
    },
  );
}

export interface DividerProps {
  readonly id?: string;
  readonly tone?: ToneToken;
}

/** Horizontal rule / divider. */
export function Divider(props: DividerProps = {}): UiNode {
  assertAuthoringKeys(props, ['tone'], 'Divider');
  return buildComponent('Divider', pickDefined({ tone: props.tone }), {
    ...(props.id !== undefined ? { id: props.id } : {}),
  });
}
