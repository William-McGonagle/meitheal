/**
 * Compose extension contribution trees into host `Slot` markers (Phase 11).
 *
 * Contributions are protocol trees from OTHER apps. They never share React state or DOM with the
 * host: the trusted runner merges serializable trees, and a bad contribution is replaced with an
 * error banner so the host view keeps rendering (error isolation). Raw child error text never
 * reaches the composed page.
 */

import type { UiNode } from '@meitheal/ui-protocol';
import { Banner } from './components/feedback.js';
import { Box } from './components/layout.js';
import { slotIdOfNode } from './slot.js';

export interface SlotContributionInput {
  /** Stable key used for the composed node id (appId/extensionId/contributionId). */
  readonly key: string;
  readonly slotId: string;
  readonly title: string;
  /** Contribution root, or `null` when mounting/rendering failed. */
  readonly tree: UiNode | null;
  /** Internal diagnostic only — never rendered into the page. */
  readonly error?: string;
  /** When set, every node type in the contribution must be in this allow-list. */
  readonly accepts?: readonly string[];
}

export interface ComposeSlotsOptions {
  /**
   * Reserved for callers that already collected host ids. Composition namespaces contribution
   * ids, so host collisions are never isolated via this set.
   */
  readonly hostIds?: ReadonlySet<string>;
}

export interface ComposeSlotsResult {
  readonly tree: UiNode;
  /** Contributions that were replaced with an isolation banner. */
  readonly isolated: readonly {
    readonly key: string;
    readonly slotId: string;
    readonly reason: string;
  }[];
}

const KEY_SAFE = /^[a-zA-Z0-9._-]{1,128}$/;

function contributionNodeId(key: string, index: number): string {
  const folded = key
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const base = folded.length > 0 && /^[a-z]/.test(folded) ? folded : `c${folded || index}`;
  return `contrib-${base}`.slice(0, 64);
}

function collectTypes(node: UiNode, into: Set<string>): void {
  into.add(node.type);
  if (!Array.isArray(node.children)) return;
  for (const ch of node.children) {
    if (typeof ch === 'object' && ch !== null && !Array.isArray(ch) && 'type' in ch) {
      collectTypes(ch as UiNode, into);
    }
  }
}

function isolationBanner(id: string, title: string): UiNode {
  return Banner({
    id,
    title: `${title} unavailable`,
    description: 'Contribution isolated by the host',
    tone: 'danger',
  });
}

/** Fold an arbitrary string into a protocol-safe node id fragment (≤48 chars, starts with a letter). */
function idFragment(raw: string, fallback: string): string {
  const folded = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (folded.length > 0 && /^[a-z]/.test(folded)) return folded;
  return fallback;
}

/**
 * Rewrite every explicit node id under a contribution so it cannot collide with the host (or with
 * other contributions). Composition namespaces foreign trees — apps may reuse common ids like
 * `root` / `title` without taking down the page.
 */
function namespaceTree(node: UiNode, prefix: string): UiNode {
  const id =
    typeof node.id === 'string' ? `${prefix}-${idFragment(node.id, 'n')}`.slice(0, 64) : node.id;
  const children = Array.isArray(node.children)
    ? node.children.map((ch) =>
        typeof ch === 'object' && ch !== null && !Array.isArray(ch) && 'type' in ch
          ? namespaceTree(ch as UiNode, prefix)
          : ch,
      )
    : node.children;
  return {
    ...node,
    ...(id !== undefined ? { id } : {}),
    ...(children !== undefined ? { children } : {}),
  };
}

function validateContribution(c: SlotContributionInput): string | undefined {
  if (c.tree === null) return c.error ?? 'contribution failed to render';
  if (c.accepts !== undefined && c.accepts.length > 0) {
    const allowed = new Set(c.accepts);
    const types = new Set<string>();
    collectTypes(c.tree, types);
    for (const type of types) {
      if (!allowed.has(type)) {
        return `component type "${type}" is not accepted by slot "${c.slotId}"`;
      }
    }
  }
  return undefined;
}

type IsolatedEntry = ComposeSlotsResult['isolated'][number];

function rewrite(
  node: UiNode,
  bySlot: Map<string, SlotContributionInput[]>,
  isolated: IsolatedEntry[],
): UiNode {
  const slotId = slotIdOfNode(node);
  const children = Array.isArray(node.children)
    ? node.children.map((ch) =>
        typeof ch === 'object' && ch !== null && !Array.isArray(ch) && 'type' in ch
          ? rewrite(ch as UiNode, bySlot, isolated)
          : ch,
      )
    : node.children;

  if (slotId === undefined) {
    return children === node.children ? node : { ...node, children };
  }

  const contribs = bySlot.get(slotId) ?? [];
  if (contribs.length === 0) {
    return children === node.children ? node : { ...node, children };
  }

  const composed: UiNode[] = [];
  for (let i = 0; i < contribs.length; i++) {
    const c = contribs[i]!;
    const id = contributionNodeId(c.key, i);
    if (!KEY_SAFE.test(c.key)) {
      isolated.push({
        key: c.key.slice(0, 64),
        slotId,
        reason: 'invalid contribution key',
      });
      composed.push(isolationBanner(id, c.title));
      continue;
    }
    const reason = validateContribution(c);
    if (reason !== undefined) {
      isolated.push({ key: c.key, slotId, reason });
      composed.push(isolationBanner(id, c.title));
      continue;
    }
    composed.push(
      Box({
        id,
        children: [namespaceTree(c.tree!, id)],
      }),
    );
  }
  return { ...node, children: composed };
}

/**
 * Replace each `Slot` marker's children with the active contributions for that slot id.
 * Contributions that fail are isolated as danger banners; the host tree always returns.
 * Foreign node ids are namespaced under the contribution wrapper so host collisions never escalate.
 */
export function composeSlots(
  hostTree: UiNode,
  contributions: readonly SlotContributionInput[],
  _options: ComposeSlotsOptions = {},
): ComposeSlotsResult {
  const bySlot = new Map<string, SlotContributionInput[]>();
  for (const c of contributions) {
    const list = bySlot.get(c.slotId) ?? [];
    list.push(c);
    bySlot.set(c.slotId, list);
  }
  const isolated: IsolatedEntry[] = [];
  const tree = rewrite(hostTree, bySlot, isolated);
  return { tree, isolated };
}
