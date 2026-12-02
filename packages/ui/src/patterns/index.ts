/**
 * Opinionated page patterns over protocol primitives.
 * Prefer these for list/record pages so apps look consistent by default.
 * Compose freely with primitives when you need a custom layout.
 */

import type {
  ActionRef,
  BadgeVariant,
  ButtonVariant,
  GapToken,
  MaxWidthToken,
  UiNode,
} from '@meitheal/ui-protocol';
import type { ActionHandle } from '../action.js';
import { Badge } from '../components/feedback.js';
import { EmptyState } from '../components/feedback.js';
import { Button } from '../components/interactive.js';
import { Grid, HStack, VStack } from '../components/layout.js';
import { Heading, Text } from '../components/text.js';
import type { ChildInput } from '../components/shared.js';
import { normalizeChildren } from '../components/shared.js';

export interface PageHeaderAction {
  readonly id?: string;
  readonly label: string;
  readonly onClick?: ActionHandle | ActionRef;
  readonly variant?: ButtonVariant;
  readonly disabled?: boolean;
}

export interface PageHeaderProps {
  readonly id?: string;
  readonly title: string;
  readonly description?: string;
  readonly actions?: readonly PageHeaderAction[];
}

/** Title band with optional description and trailing actions (primary last). */
export function PageHeader(props: PageHeaderProps): UiNode {
  const actions =
    props.actions === undefined
      ? undefined
      : props.actions.map((a, i) =>
          Button({
            id: a.id ?? `page-header-action-${i}`,
            label: a.label,
            variant: a.variant ?? (i === props.actions!.length - 1 ? 'primary' : 'secondary'),
            ...(a.disabled !== undefined ? { disabled: a.disabled } : {}),
            ...(a.onClick !== undefined ? { onClick: a.onClick } : {}),
          }),
        );

  return HStack({
    id: props.id ?? 'page-header',
    gap: 'md',
    align: 'start',
    justify: 'between',
    children: [
      VStack({
        id: `${props.id ?? 'page-header'}-copy`,
        gap: 'xs',
        children: [
          Heading({
            id: `${props.id ?? 'page-header'}-title`,
            level: 1,
            content: props.title,
          }),
          ...(props.description !== undefined
            ? [
                Text({
                  id: `${props.id ?? 'page-header'}-desc`,
                  content: props.description,
                  variant: 'muted',
                }),
              ]
            : []),
        ],
      }),
      ...(actions !== undefined && actions.length > 0
        ? [
            HStack({
              id: `${props.id ?? 'page-header'}-actions`,
              gap: 'sm',
              align: 'center',
              children: actions,
            }),
          ]
        : []),
    ],
  });
}

export interface ToolbarProps {
  readonly id?: string;
  readonly leading?: ChildInput;
  readonly trailing?: ChildInput;
  readonly gap?: GapToken;
}

/** Filter / action row: leading (filters) · trailing (buttons). */
export function Toolbar(props: ToolbarProps): UiNode {
  const leading = normalizeChildren(props.leading, 'HStack');
  const trailing = normalizeChildren(props.trailing, 'HStack');
  return HStack({
    id: props.id ?? 'toolbar',
    gap: props.gap ?? 'sm',
    align: 'end',
    justify: 'between',
    children: [
      ...(leading !== undefined
        ? [
            HStack({
              id: `${props.id ?? 'toolbar'}-leading`,
              gap: 'sm',
              align: 'end',
              children: leading,
            }),
          ]
        : []),
      ...(trailing !== undefined
        ? [
            HStack({
              id: `${props.id ?? 'toolbar'}-trailing`,
              gap: 'sm',
              align: 'center',
              children: trailing,
            }),
          ]
        : []),
    ],
  });
}

export interface PaginationBarProps {
  readonly id?: string;
  readonly page: number;
  readonly pageCount: number;
  readonly onPrev: ActionHandle | ActionRef;
  readonly onNext: ActionHandle | ActionRef;
  readonly label?: string;
}

/** Compact prev/next pager with page label. */
export function PaginationBar(props: PaginationBarProps): UiNode {
  const page = Math.max(1, props.page);
  const pageCount = Math.max(1, props.pageCount);
  const label = props.label ?? `Page ${page} of ${pageCount}`;
  return HStack({
    id: props.id ?? 'pagination',
    gap: 'sm',
    align: 'center',
    justify: 'between',
    children: [
      Text({
        id: `${props.id ?? 'pagination'}-label`,
        content: label,
        variant: 'muted',
      }),
      HStack({
        id: `${props.id ?? 'pagination'}-controls`,
        gap: 'sm',
        children: [
          Button({
            id: `${props.id ?? 'pagination'}-prev`,
            label: 'Previous',
            variant: 'secondary',
            size: 'sm',
            disabled: page <= 1,
            onClick: props.onPrev,
          }),
          Button({
            id: `${props.id ?? 'pagination'}-next`,
            label: 'Next',
            variant: 'secondary',
            size: 'sm',
            disabled: page >= pageCount,
            onClick: props.onNext,
          }),
        ],
      }),
    ],
  });
}

export interface EmptyCollectionAction {
  readonly label: string;
  readonly onClick: ActionHandle | ActionRef;
  readonly variant?: ButtonVariant;
}

export interface EmptyCollectionProps {
  readonly id?: string;
  readonly title: string;
  readonly description?: string;
  readonly primaryAction?: EmptyCollectionAction;
  readonly secondaryAction?: EmptyCollectionAction;
}

/** Empty list/collection with optional CTAs (uses EmptyState.actions). */
export function EmptyCollection(props: EmptyCollectionProps): UiNode {
  const actions: EmptyCollectionAction[] = [];
  if (props.secondaryAction !== undefined) actions.push(props.secondaryAction);
  if (props.primaryAction !== undefined) {
    actions.push({
      ...props.primaryAction,
      variant: props.primaryAction.variant ?? 'primary',
    });
  }
  return EmptyState({
    id: props.id ?? 'empty',
    title: props.title,
    ...(props.description !== undefined ? { description: props.description } : {}),
    ...(actions.length > 0
      ? {
          actions: actions.map((a) => ({
            label: a.label,
            onClick: a.onClick,
            ...(a.variant !== undefined ? { variant: a.variant } : {}),
          })),
        }
      : {}),
  });
}

const STATUS_BADGE: Record<string, BadgeVariant> = {
  active: 'success',
  open: 'accent',
  paid: 'success',
  inactive: 'neutral',
  draft: 'neutral',
  warning: 'warning',
  error: 'danger',
  danger: 'danger',
  success: 'success',
};

export interface StatusBadgeProps {
  readonly id?: string;
  readonly status: string;
  readonly label?: string;
  readonly variant?: BadgeVariant;
}

/** Map common status strings to Badge variants. */
export function StatusBadge(props: StatusBadgeProps): UiNode {
  const key = props.status.trim().toLowerCase();
  const variant = props.variant ?? STATUS_BADGE[key] ?? 'neutral';
  return Badge({
    ...(props.id !== undefined ? { id: props.id } : {}),
    label: props.label ?? props.status,
    variant,
  });
}

export interface DataListLayoutProps {
  readonly id?: string;
  readonly maxWidth?: MaxWidthToken;
  readonly header: UiNode;
  readonly toolbar?: UiNode;
  readonly body: UiNode;
  readonly footer?: UiNode;
}

/** Standard list page: header → toolbar → body → footer. */
export function DataListLayout(props: DataListLayoutProps): UiNode {
  return VStack({
    id: props.id ?? 'data-list',
    gap: 'lg',
    maxWidth: props.maxWidth ?? 'xl',
    children: [
      props.header,
      ...(props.toolbar !== undefined ? [props.toolbar] : []),
      props.body,
      ...(props.footer !== undefined ? [props.footer] : []),
    ],
  });
}

export interface RecordLayoutProps {
  readonly id?: string;
  readonly maxWidth?: MaxWidthToken;
  readonly header: UiNode;
  readonly toolbar?: UiNode;
  readonly main: UiNode;
  readonly sidebar?: UiNode;
  readonly tabs?: UiNode;
}

/** Standard record page: header → toolbar → main+sidebar → tabs. */
export function RecordLayout(props: RecordLayoutProps): UiNode {
  const hasSidebar = props.sidebar !== undefined;
  return VStack({
    id: props.id ?? 'record',
    gap: 'lg',
    maxWidth: props.maxWidth ?? 'xl',
    children: [
      props.header,
      ...(props.toolbar !== undefined ? [props.toolbar] : []),
      hasSidebar
        ? Grid({
            id: `${props.id ?? 'record'}-body`,
            columns: { base: 1, md: 3 },
            gap: 'md',
            children: [
              VStack({
                id: `${props.id ?? 'record'}-main`,
                gap: 'md',
                children: props.main,
              }),
              VStack({
                id: `${props.id ?? 'record'}-sidebar`,
                gap: 'md',
                children: props.sidebar!,
              }),
            ],
          })
        : props.main,
      ...(props.tabs !== undefined ? [props.tabs] : []),
    ],
  });
}
