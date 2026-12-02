import type { HeadingLevel, TextVariant, ToneToken, UiNode } from '@meitheal/ui-protocol';
import { assertAuthoringKeys, assertSafeText, buildComponent, pickDefined } from './shared.js';

export interface TextProps {
  readonly id?: string;
  readonly content: string;
  readonly variant?: TextVariant;
  readonly tone?: ToneToken;
}

/** Plain-text paragraph. Content is never interpreted as HTML. */
export function Text(props: TextProps): UiNode {
  assertAuthoringKeys(props, ['content', 'variant', 'tone'], 'Text');
  const content = assertSafeText(props.content, 'content');
  return buildComponent(
    'Text',
    pickDefined({ content, variant: props.variant, tone: props.tone }),
    props.id !== undefined ? { id: props.id } : {},
  );
}

export interface HeadingProps {
  readonly id?: string;
  readonly content: string;
  readonly level?: HeadingLevel;
}

/** Plain-text heading (levels 1–6). */
export function Heading(props: HeadingProps): UiNode {
  assertAuthoringKeys(props, ['content', 'level'], 'Heading');
  const content = assertSafeText(props.content, 'content');
  return buildComponent(
    'Heading',
    pickDefined({ content, level: props.level }),
    props.id !== undefined ? { id: props.id } : {},
  );
}

export interface CodeProps {
  readonly id?: string;
  readonly content: string;
}

/** Plain-text code snippet. */
export function Code(props: CodeProps): UiNode {
  assertAuthoringKeys(props, ['content'], 'Code');
  const content = assertSafeText(props.content, 'content');
  return buildComponent('Code', { content }, props.id !== undefined ? { id: props.id } : {});
}

export interface LabelProps {
  readonly id?: string;
  readonly content: string;
  readonly tone?: ToneToken;
}

/**
 * First-class protocol `Label` (1.1).
 * Previous helper emitted `Text` with `variant: 'label'`; that remains valid wire but
 * this export now produces the dedicated Label component.
 */
export function Label(props: LabelProps): UiNode {
  assertAuthoringKeys(props, ['content', 'tone'], 'Label');
  const content = assertSafeText(props.content, 'content');
  return buildComponent(
    'Label',
    pickDefined({ content, tone: props.tone }),
    props.id !== undefined ? { id: props.id } : {},
  );
}

/**
 * Back-compat alias: emits protocol `Text` with `variant: 'label'` (valid on 1.0.0+).
 * Prefer {@link Label} for new authoring.
 */
export function LabelText(props: LabelProps): UiNode {
  assertAuthoringKeys(props, ['content', 'tone'], 'LabelText');
  const content = assertSafeText(props.content, 'content');
  return buildComponent(
    'Text',
    pickDefined({ content, variant: 'label' as const, tone: props.tone }),
    props.id !== undefined ? { id: props.id } : {},
  );
}
