import type { GapToken, UiNode } from '@meitheal/ui-protocol';
import { authoringError } from './errors.js';
import { Box } from './components/layout.js';
import type { ChildInput } from './components/shared.js';

/** Node-id prefix the runner recognises as a composition point. Authors never see it on the wire. */
export const SLOT_NODE_PREFIX = 'slot-';

const SLOT_ID = /^[a-z][a-z0-9-]{0,58}$/;

export interface SlotProps {
  /** Rendered only while the slot has no contributions (empty state / default content). */
  readonly fallback?: ChildInput;
  readonly padding?: GapToken;
  readonly gap?: GapToken;
}

/**
 * Mark where an interface slot is composed into this view. The slot id must be declared by the
 * interface the view implements. Extensions contribute protocol trees here; the host never receives
 * (or renders) another app's markup. At composition time the runner replaces this node's children
 * with the active, permitted contributions and validates the result as one protocol tree.
 */
export function Slot(slotId: string, props: SlotProps = {}): UiNode {
  if (typeof slotId !== 'string' || !SLOT_ID.test(slotId)) {
    throw authoringError(`Slot: invalid slot id "${String(slotId)}"`);
  }
  return Box({
    id: `${SLOT_NODE_PREFIX}${slotId}`,
    ...(props.padding !== undefined ? { padding: props.padding } : {}),
    ...(props.gap !== undefined ? { gap: props.gap } : {}),
    ...(props.fallback !== undefined ? { children: props.fallback } : {}),
  });
}

/** Slot id when `node` is a composition point, else undefined. */
export function slotIdOfNode(node: UiNode): string | undefined {
  if (node.type !== 'Box' || typeof node.id !== 'string') return undefined;
  if (!node.id.startsWith(SLOT_NODE_PREFIX)) return undefined;
  const id = node.id.slice(SLOT_NODE_PREFIX.length);
  return SLOT_ID.test(id) ? id : undefined;
}
