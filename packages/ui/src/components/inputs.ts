import type { UiNode } from '@meitheal/ui-protocol';
import type { FieldBinding } from '../bind.js';
import {
  applyBinding,
  assertAuthoringKeys,
  assertSafeOptionalText,
  assertSafeText,
  authoringError,
  buildComponent,
  pickDefined,
} from './shared.js';

interface ControlBase {
  readonly id?: string;
  readonly name?: string;
  /** Present when spreading {@link bind}(); authoring-only, not sent on the wire. */
  readonly path?: string;
  readonly label: string;
  readonly description?: string;
  readonly disabled?: boolean;
  readonly bind?: FieldBinding;
}

const CONTROL_KEYS = [
  'name',
  'label',
  'description',
  'disabled',
  'placeholder',
  'value',
  'required',
  'checked',
  'options',
  'rows',
  'min',
  'max',
  'step',
] as const;

export interface TextInputProps extends ControlBase {
  readonly placeholder?: string;
  readonly value?: string;
  readonly required?: boolean;
}

function controlName(props: ControlBase): string {
  if (props.bind !== undefined) return props.bind.name;
  if (props.name !== undefined) return props.name;
  throw authoringError('Form control requires name or bind()');
}

/** Single-line text field (protocol `TextInput`). Must live inside a `Form`. */
export function TextInput(props: TextInputProps): UiNode {
  assertAuthoringKeys(props, CONTROL_KEYS, 'TextInput', ['bind', 'path']);
  const name = controlName(props);
  const wire = pickDefined({
    name,
    label: assertSafeText(props.label, 'label'),
    description: assertSafeOptionalText(props.description, 'description'),
    placeholder: assertSafeOptionalText(props.placeholder, 'placeholder'),
    value: assertSafeOptionalText(props.value, 'value'),
    disabled: props.disabled,
    required: props.required,
  });
  applyBinding(wire, props.bind);
  return buildComponent('TextInput', wire, props.id !== undefined ? { id: props.id } : {});
}

/** Alias for {@link TextInput} matching the Phase 10.02 naming. */
export const Input = TextInput;
export type InputProps = TextInputProps;

export interface NumberInputProps extends ControlBase {
  readonly value?: number;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly required?: boolean;
}

/** Numeric field. Must live inside a `Form`. */
export function NumberInput(props: NumberInputProps): UiNode {
  assertAuthoringKeys(props, CONTROL_KEYS, 'NumberInput', ['bind', 'path']);
  const name = controlName(props);
  const wire = pickDefined({
    name,
    label: assertSafeText(props.label, 'label'),
    description: assertSafeOptionalText(props.description, 'description'),
    value: props.value,
    min: props.min,
    max: props.max,
    step: props.step,
    disabled: props.disabled,
    required: props.required,
  });
  applyBinding(wire, props.bind);
  return buildComponent('NumberInput', wire, props.id !== undefined ? { id: props.id } : {});
}

export interface TextAreaProps extends ControlBase {
  readonly placeholder?: string;
  readonly value?: string;
  readonly rows?: number;
  readonly required?: boolean;
}

/** Multi-line text field. Must live inside a `Form`. */
export function TextArea(props: TextAreaProps): UiNode {
  assertAuthoringKeys(props, CONTROL_KEYS, 'TextArea', ['bind', 'path']);
  const name = controlName(props);
  const wire = pickDefined({
    name,
    label: assertSafeText(props.label, 'label'),
    description: assertSafeOptionalText(props.description, 'description'),
    placeholder: assertSafeOptionalText(props.placeholder, 'placeholder'),
    value: assertSafeOptionalText(props.value, 'value'),
    rows: props.rows,
    disabled: props.disabled,
    required: props.required,
  });
  applyBinding(wire, props.bind);
  return buildComponent('TextArea', wire, props.id !== undefined ? { id: props.id } : {});
}

export interface SelectOption {
  readonly value: string;
  readonly label: string;
}

export interface SelectProps extends ControlBase {
  readonly options: readonly SelectOption[];
  readonly value?: string;
  readonly required?: boolean;
}

/** Select dropdown. Must live inside a `Form`. */
export function Select(props: SelectProps): UiNode {
  assertAuthoringKeys(props, CONTROL_KEYS, 'Select', ['bind', 'path']);
  const name = controlName(props);
  const options = props.options.map((o) => ({
    value: assertSafeText(o.value, 'option.value', { max: 256 }),
    label: assertSafeText(o.label, 'option.label'),
  }));
  const wire = pickDefined({
    name,
    label: assertSafeText(props.label, 'label'),
    description: assertSafeOptionalText(props.description, 'description'),
    options,
    value: assertSafeOptionalText(props.value, 'value', { max: 256 }),
    disabled: props.disabled,
    required: props.required,
  });
  applyBinding(wire, props.bind);
  return buildComponent('Select', wire, props.id !== undefined ? { id: props.id } : {});
}

export interface CheckboxProps extends ControlBase {
  readonly checked?: boolean;
}

/** Checkbox. Must live inside a `Form`. */
export function Checkbox(props: CheckboxProps): UiNode {
  assertAuthoringKeys(props, CONTROL_KEYS, 'Checkbox', ['bind', 'path']);
  const name = controlName(props);
  const wire = pickDefined({
    name,
    label: assertSafeText(props.label, 'label'),
    description: assertSafeOptionalText(props.description, 'description'),
    checked: props.checked,
    disabled: props.disabled,
  });
  applyBinding(wire, props.bind);
  return buildComponent('Checkbox', wire, props.id !== undefined ? { id: props.id } : {});
}

export interface SwitchProps extends ControlBase {
  readonly checked?: boolean;
}

/** Toggle switch. Must live inside a `Form`. */
export function Switch(props: SwitchProps): UiNode {
  assertAuthoringKeys(props, CONTROL_KEYS, 'Switch', ['bind', 'path']);
  const name = controlName(props);
  const wire = pickDefined({
    name,
    label: assertSafeText(props.label, 'label'),
    description: assertSafeOptionalText(props.description, 'description'),
    checked: props.checked,
    disabled: props.disabled,
  });
  applyBinding(wire, props.bind);
  return buildComponent('Switch', wire, props.id !== undefined ? { id: props.id } : {});
}

export interface DateInputProps extends ControlBase {
  /** ISO date `YYYY-MM-DD`. */
  readonly value?: string;
  readonly required?: boolean;
}

/** Date field (`YYYY-MM-DD`). Must live inside a `Form`. */
export function DateInput(props: DateInputProps): UiNode {
  assertAuthoringKeys(props, CONTROL_KEYS, 'DateInput', ['bind', 'path']);
  const name = controlName(props);
  const wire = pickDefined({
    name,
    label: assertSafeText(props.label, 'label'),
    description: assertSafeOptionalText(props.description, 'description'),
    value: props.value,
    disabled: props.disabled,
    required: props.required,
  });
  applyBinding(wire, props.bind);
  return buildComponent('DateInput', wire, props.id !== undefined ? { id: props.id } : {});
}
