import type { UiNode } from '../src/index.js';

export function box(children: UiNode[], id?: string): UiNode {
  const n: UiNode = { type: 'Box', props: {}, children };
  return id !== undefined ? { ...n, id } : n;
}

export function text(content: string, id?: string): UiNode {
  const n: UiNode = { type: 'Text', props: { content } };
  return id !== undefined ? { ...n, id } : n;
}

export function button(label: string, action?: string): UiNode {
  const props: Record<string, unknown> = { label };
  if (action !== undefined) props['onClick'] = { action };
  return { type: 'Button', props };
}

export function form(children: UiNode[], onSubmit?: string): UiNode {
  const props: Record<string, unknown> = {};
  if (onSubmit !== undefined) props['onSubmit'] = { action: onSubmit };
  return { type: 'Form', props, children };
}

export function textInput(name: string, label: string): UiNode {
  return { type: 'TextInput', props: { name, label } };
}

export function validRoot(children: UiNode[] = [text('Hello')]): UiNode {
  return box(children, 'root');
}
