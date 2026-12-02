import {
  FORM_CONTROL_TYPES,
  type ActionRef,
  type ButtonVariant,
  type ComponentType,
  type SizeToken,
  type UiNode,
} from '@meitheal/ui-protocol';
import type { ActionHandle } from '../action.js';
import type { FieldBinding } from '../bind.js';
import { authoringError } from '../errors.js';
import {
  assertAuthoringKeys,
  assertSafeOptionalText,
  assertSafeText,
  buildComponent,
  normalizeChildren,
  pickDefined,
  resolveAction,
  type ChildInput,
} from './shared.js';

export interface ButtonProps {
  readonly id?: string;
  readonly label: string;
  readonly variant?: ButtonVariant;
  readonly size?: SizeToken;
  readonly disabled?: boolean;
  readonly onClick?: ActionHandle | ActionRef;
}

/** Button that triggers a named action (never inline handlers). */
export function Button(props: ButtonProps): UiNode {
  assertAuthoringKeys(props, ['label', 'variant', 'size', 'disabled'], 'Button', ['onClick']);
  const onClick = resolveAction(props.onClick);
  return buildComponent(
    'Button',
    pickDefined({
      label: assertSafeText(props.label, 'label'),
      variant: props.variant,
      size: props.size,
      disabled: props.disabled,
      onClick,
    }),
    props.id !== undefined ? { id: props.id } : {},
  );
}

export interface FormProps {
  readonly id?: string;
  readonly onSubmit?: ActionHandle | ActionRef;
  readonly children?: ChildInput;
}

/** Form container; form controls must be descendants of Form. */
export function Form(props: FormProps): UiNode {
  assertAuthoringKeys(props, [], 'Form', ['onSubmit', 'children']);
  const children = normalizeChildren(props.children, 'Form');
  const onSubmit = resolveAction(props.onSubmit);
  return buildComponent('Form', pickDefined({ onSubmit }), {
    ...(props.id !== undefined ? { id: props.id } : {}),
    ...(children !== undefined ? { children } : {}),
  });
}

export interface FieldProps {
  readonly id?: string;
  readonly label: string;
  readonly description?: string;
  readonly error?: string;
  readonly bind?: FieldBinding;
  /** Exactly one form-control child. */
  readonly children: UiNode;
}

/**
 * First-class protocol `Field` (1.1): label + optional description/error wrapping
 * exactly one form control.
 */
export function Field(props: FieldProps): UiNode {
  assertAuthoringKeys(props, ['label', 'description', 'error'], 'Field', ['bind', 'children']);
  if (props.children === null || typeof props.children !== 'object') {
    throw authoringError('Field requires exactly one form-control child');
  }
  if (!FORM_CONTROL_TYPES.has(props.children.type as ComponentType)) {
    throw authoringError('Field child must be a form control');
  }
  return buildComponent(
    'Field',
    pickDefined({
      label: assertSafeText(props.label, 'label'),
      description: assertSafeOptionalText(props.description, 'description'),
      error: assertSafeOptionalText(props.error, 'error'),
    }),
    {
      ...(props.id !== undefined ? { id: props.id } : {}),
      children: [props.children],
    },
  );
}

export interface DialogProps {
  readonly id?: string;
  readonly title: string;
  /**
   * Open state is host-owned on the wire and must be driven from view state.
   * Focus trap / return are host responsibilities.
   */
  readonly open: boolean;
  readonly onClose?: ActionHandle | ActionRef;
  readonly children?: ChildInput;
}

/**
 * Modal dialog. Drive `open` from session state; handle `onClose` by updating that state.
 * Nested dialogs are depth-bounded by the protocol validator.
 */
export function Dialog(props: DialogProps): UiNode {
  assertAuthoringKeys(props, ['title', 'open'], 'Dialog', ['onClose', 'children']);
  const children = normalizeChildren(props.children, 'Dialog');
  const onClose = resolveAction(props.onClose);
  return buildComponent(
    'Dialog',
    pickDefined({
      title: assertSafeText(props.title, 'title'),
      open: props.open,
      onClose,
    }),
    {
      ...(props.id !== undefined ? { id: props.id } : {}),
      ...(children !== undefined ? { children } : {}),
    },
  );
}

export interface TabItem {
  readonly id: string;
  readonly label: string;
}

export interface TabsProps {
  readonly id?: string;
  readonly items: readonly TabItem[];
  readonly activeId?: string;
  readonly onChange?: ActionHandle | ActionRef;
  readonly children?: ChildInput;
}

/** Tab strip with optional panel children. */
export function Tabs(props: TabsProps): UiNode {
  assertAuthoringKeys(props, ['items', 'activeId'], 'Tabs', ['onChange', 'children']);
  const children = normalizeChildren(props.children, 'Tabs');
  const items = props.items.map((item) => ({
    id: item.id,
    label: assertSafeText(item.label, 'tab.label'),
  }));
  const onChange = resolveAction(props.onChange);
  return buildComponent(
    'Tabs',
    pickDefined({
      items,
      activeId: props.activeId,
      onChange,
    }),
    {
      ...(props.id !== undefined ? { id: props.id } : {}),
      ...(children !== undefined ? { children } : {}),
    },
  );
}

export interface LinkProps {
  readonly id?: string;
  readonly href: string;
  readonly label: string;
  readonly external?: boolean;
}

/**
 * Navigation link. Internal routes (`/...`) by default.
 * External https requires host `allowExternalHttpsLinks`. Prefer host-owned navigate effects for app routing.
 */
export function Link(props: LinkProps): UiNode {
  assertAuthoringKeys(props, ['href', 'label', 'external'], 'Link');
  return buildComponent(
    'Link',
    pickDefined({
      href: props.href,
      label: assertSafeText(props.label, 'label'),
      external: props.external,
    }),
    props.id !== undefined ? { id: props.id } : {},
  );
}
