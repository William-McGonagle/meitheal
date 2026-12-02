import type {
  ActionRef,
  BadgeVariant,
  ButtonVariant,
  SizeToken,
  ToneToken,
  UiNode,
} from '@meitheal/ui-protocol';
import type { ActionHandle } from '../action.js';
import { authoringError } from '../errors.js';
import {
  assertAuthoringKeys,
  assertSafeOptionalText,
  assertSafeText,
  buildComponent,
  pickDefined,
  resolveAction,
} from './shared.js';

export interface BadgeProps {
  readonly id?: string;
  readonly label: string;
  readonly variant?: BadgeVariant;
}

/** Status / count badge. */
export function Badge(props: BadgeProps): UiNode {
  assertAuthoringKeys(props, ['label', 'variant'], 'Badge');
  return buildComponent(
    'Badge',
    pickDefined({
      label: assertSafeText(props.label, 'label'),
      variant: props.variant,
    }),
    props.id !== undefined ? { id: props.id } : {},
  );
}

export interface BannerProps {
  readonly id?: string;
  readonly title: string;
  readonly description?: string;
  readonly tone?: ToneToken;
}

/** Inline banner message. */
export function Banner(props: BannerProps): UiNode {
  assertAuthoringKeys(props, ['title', 'description', 'tone'], 'Banner');
  return buildComponent(
    'Banner',
    pickDefined({
      title: assertSafeText(props.title, 'title'),
      description: assertSafeOptionalText(props.description, 'description'),
      tone: props.tone,
    }),
    props.id !== undefined ? { id: props.id } : {},
  );
}

export interface AlertProps {
  readonly id?: string;
  readonly title: string;
  readonly description?: string;
  readonly tone?: ToneToken;
}

/** Alert / callout. */
export function Alert(props: AlertProps): UiNode {
  assertAuthoringKeys(props, ['title', 'description', 'tone'], 'Alert');
  return buildComponent(
    'Alert',
    pickDefined({
      title: assertSafeText(props.title, 'title'),
      description: assertSafeOptionalText(props.description, 'description'),
      tone: props.tone,
    }),
    props.id !== undefined ? { id: props.id } : {},
  );
}

export interface EmptyStateAction {
  readonly label: string;
  readonly onClick: ActionHandle | ActionRef;
  readonly variant?: ButtonVariant;
}

export interface EmptyStateProps {
  readonly id?: string;
  readonly title: string;
  readonly description?: string;
  readonly actions?: readonly EmptyStateAction[];
}

/** Empty-collection placeholder. */
export function EmptyState(props: EmptyStateProps): UiNode {
  assertAuthoringKeys(props, ['title', 'description', 'actions'], 'EmptyState');
  const actions =
    props.actions === undefined
      ? undefined
      : props.actions.map((a) => {
          const onClick = resolveAction(a.onClick);
          if (onClick === undefined) {
            throw authoringError('EmptyState action requires onClick');
          }
          return pickDefined({
            label: assertSafeText(a.label, 'actions.label'),
            onClick,
            variant: a.variant,
          });
        });
  return buildComponent(
    'EmptyState',
    pickDefined({
      title: assertSafeText(props.title, 'title'),
      description: assertSafeOptionalText(props.description, 'description'),
      actions,
    }),
    props.id !== undefined ? { id: props.id } : {},
  );
}

export interface SpinnerProps {
  readonly id?: string;
  readonly label: string;
  readonly size?: SizeToken;
}

/** Loading spinner with required accessible label. */
export function Spinner(props: SpinnerProps): UiNode {
  assertAuthoringKeys(props, ['label', 'size'], 'Spinner');
  return buildComponent(
    'Spinner',
    pickDefined({
      label: assertSafeText(props.label, 'label'),
      size: props.size,
    }),
    props.id !== undefined ? { id: props.id } : {},
  );
}
