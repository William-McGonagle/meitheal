import {
  COMPONENT_PROPS_SCHEMAS,
  LEAF_TYPES,
  MAX_CHILDREN_PER_NODE,
  type ActionRef,
  type ComponentType,
  type SemanticRole,
  type UiNode,
} from '@meitheal/ui-protocol';
import type { ActionHandle } from '../action.js';
import { toActionRef } from '../action.js';
import type { FieldBinding } from '../bind.js';
import { authoringError } from '../errors.js';
import { createNode } from '../node.js';
import {
  assertChildrenBound,
  assertOnlyKeys,
  assertSafeOptionalText,
  assertSafeText,
  POLLUTION_KEYS,
} from '../safe.js';

export type ChildInput = UiNode | readonly UiNode[];

/** Shared layout a11y authoring props (protocol 1.1). */
export interface LayoutA11yProps {
  readonly role?: SemanticRole;
  readonly ariaLabel?: string;
  readonly ariaDescribedBy?: string;
}

export const LAYOUT_A11Y_KEYS = ['role', 'ariaLabel', 'ariaDescribedBy'] as const;

export function pickLayoutA11y(props: LayoutA11yProps): Record<string, unknown> {
  return pickDefined({
    role: props.role,
    ariaLabel:
      props.ariaLabel !== undefined ? assertSafeText(props.ariaLabel, 'ariaLabel') : undefined,
    ariaDescribedBy: props.ariaDescribedBy,
  });
}

export function assertAuthoringKeys(
  props: object,
  protocolKeys: readonly string[],
  where: string,
  extra: readonly string[] = [],
): void {
  const allowed = new Set<string>(['id', ...protocolKeys, ...extra]);
  assertOnlyKeys(props as Record<string, unknown>, allowed, where);
}

export function normalizeChildren(
  children: ChildInput | undefined,
  type: ComponentType,
): readonly UiNode[] | undefined {
  if (children === undefined) {
    return undefined;
  }
  const list = Array.isArray(children) ? [...children] : [children];
  if (LEAF_TYPES.has(type) && list.length > 0) {
    throw authoringError(`${type} must not have children`);
  }
  assertChildrenBound(list, type);
  for (const child of list) {
    if (child === null || typeof child !== 'object' || typeof child.type !== 'string') {
      throw authoringError(`${type}: invalid child node`);
    }
  }
  return list;
}

export function resolveAction(value: ActionHandle | ActionRef | undefined): ActionRef | undefined {
  return toActionRef(value);
}

/** Merge FieldBinding name into props. */
export function applyBinding(
  props: Record<string, unknown>,
  binding: FieldBinding | undefined,
): void {
  if (binding === undefined) return;
  props['name'] = binding.name;
}

export function buildComponent(
  type: ComponentType,
  props: Record<string, unknown>,
  options: { readonly id?: string; readonly children?: readonly UiNode[] } = {},
): UiNode {
  for (const key of Object.keys(props)) {
    if (POLLUTION_KEYS.has(key)) {
      throw authoringError(`${type}: forbidden prop "${key}"`);
    }
  }

  const schema = COMPONENT_PROPS_SCHEMAS[type];
  const parsed = schema.safeParse(props);
  if (!parsed.success) {
    throw authoringError(`${type}: invalid props`, {
      issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
    });
  }

  return createNode(type, parsed.data as Record<string, unknown>, {
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.children !== undefined ? { children: options.children } : {}),
  });
}

export function pickDefined(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export {
  assertOnlyKeys,
  assertSafeText,
  assertSafeOptionalText,
  MAX_CHILDREN_PER_NODE,
  authoringError,
};
