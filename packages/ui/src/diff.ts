import {
  applyPatch,
  canonicalizeTree,
  MAX_PATCH_OPS,
  resolveTableRowKey,
  type PatchOp,
  type UiNode,
  type UiPatch,
} from '@meitheal/ui-protocol';
import { authoringError } from './errors.js';

function sameProps(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return canonicalizeTree({ type: '_', props: a }) === canonicalizeTree({ type: '_', props: b });
}

function indexChildren(
  children: readonly UiNode[] | undefined,
): Map<string, { node: UiNode; index: number }> {
  const map = new Map<string, { node: UiNode; index: number }>();
  if (!children) return map;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (child.id === undefined) continue;
    map.set(child.id, { node: child, index: i });
  }
  return map;
}

/** Relative order of shared keys must be identical; otherwise a move occurred. */
function relativeOrderPreserved(prevIds: readonly string[], nextIds: readonly string[]): boolean {
  const nextSet = new Set(nextIds);
  const prevShared = prevIds.filter((id) => nextSet.has(id));
  const prevSet = new Set(prevIds);
  const nextShared = nextIds.filter((id) => prevSet.has(id));
  if (prevShared.length !== nextShared.length) return false;
  for (let i = 0; i < prevShared.length; i++) {
    if (prevShared[i] !== nextShared[i]) return false;
  }
  return true;
}

function rootReplace(before: UiNode, after: UiNode): UiPatch {
  const rootId = after.id ?? before.id;
  if (rootId === undefined) {
    throw authoringError('diffTrees requires a rooted tree with an id on the root');
  }
  return { ops: [{ op: 'replace', id: rootId, node: after }] };
}

function asRowRecords(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value)) return null;
  const out: Record<string, unknown>[] = [];
  for (const row of value) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return null;
    out.push(row as Record<string, unknown>);
  }
  return out;
}

function tableMetaEqual(prev: Record<string, unknown>, next: Record<string, unknown>): boolean {
  const prevMeta = { ...prev };
  const nextMeta = { ...next };
  delete prevMeta['rows'];
  delete nextMeta['rows'];
  return sameProps(prevMeta, nextMeta);
}

/**
 * When two Tables share an id and only rows change (with stable row keys),
 * emit additive replaceRow/insertRow/removeRow ops.
 */
function diffTableRows(prev: UiNode, next: UiNode): PatchOp[] | null {
  if (prev.type !== 'Table' || next.type !== 'Table') return null;
  if (prev.id === undefined || next.id === undefined || prev.id !== next.id) return null;
  if (!tableMetaEqual(prev.props, next.props)) return null;

  const rowKeyColumn =
    typeof next.props['rowKey'] === 'string'
      ? next.props['rowKey']
      : typeof prev.props['rowKey'] === 'string'
        ? prev.props['rowKey']
        : undefined;

  const prevRows = asRowRecords(prev.props['rows']);
  const nextRows = asRowRecords(next.props['rows']);
  if (prevRows === null || nextRows === null) return null;

  const prevKeyed = new Map<string, { row: Record<string, unknown>; index: number }>();
  const nextKeyed = new Map<string, { row: Record<string, unknown>; index: number }>();

  for (let i = 0; i < prevRows.length; i++) {
    const key = resolveTableRowKey(prevRows[i]!, rowKeyColumn);
    if (key === undefined) return null;
    if (prevKeyed.has(key)) return null;
    prevKeyed.set(key, { row: prevRows[i]!, index: i });
  }
  for (let i = 0; i < nextRows.length; i++) {
    const key = resolveTableRowKey(nextRows[i]!, rowKeyColumn);
    if (key === undefined) return null;
    if (nextKeyed.has(key)) return null;
    nextKeyed.set(key, { row: nextRows[i]!, index: i });
  }

  const prevKeys = [...prevKeyed.keys()];
  const nextKeys = [...nextKeyed.keys()];
  if (!relativeOrderPreserved(prevKeys, nextKeys)) {
    // Reorders are expressed as a full table replace for simplicity/correctness.
    return null;
  }

  const ops: PatchOp[] = [];
  const tableId = next.id;

  const toRemove = prevKeys.filter((k) => !nextKeyed.has(k));
  toRemove.sort((a, b) => (prevKeyed.get(b)?.index ?? 0) - (prevKeyed.get(a)?.index ?? 0));
  for (const key of toRemove) {
    ops.push({ op: 'removeRow', tableId, rowKey: key });
  }

  for (let i = 0; i < nextRows.length; i++) {
    const row = nextRows[i]!;
    const key = resolveTableRowKey(row, rowKeyColumn)!;
    const prior = prevKeyed.get(key);
    const wireRow = row as Record<string, string | number | boolean | null>;
    if (prior === undefined) {
      ops.push({ op: 'insertRow', tableId, index: i, row: wireRow });
    } else if (
      canonicalizeTree({ type: '_', props: prior.row }) !==
      canonicalizeTree({ type: '_', props: row })
    ) {
      ops.push({ op: 'replaceRow', tableId, rowKey: key, row: wireRow });
    }
  }

  return ops;
}

/**
 * Deterministic tree diff producing protocol patch ops.
 * Keyed children (stable `id`s) yield insert/remove/replace ops; keyed table rows
 * yield replaceRow/insertRow/removeRow. Unkeyed subtrees or reorders replace the parent.
 * When ops would exceed {@link MAX_PATCH_OPS}, falls back to a single root replace.
 */
export function diffTrees(before: UiNode, after: UiNode): UiPatch {
  if (canonicalizeTree(before) === canonicalizeTree(after)) {
    return rootReplace(before, after);
  }

  const collected: PatchOp[] = [];

  const diffNode = (prev: UiNode, next: UiNode): void => {
    if (canonicalizeTree(prev) === canonicalizeTree(next)) return;

    if (prev.id === undefined || next.id === undefined || prev.id !== next.id) {
      const id = next.id ?? prev.id;
      if (id === undefined) {
        collected.push(...rootReplace(prev, next).ops);
        return;
      }
      collected.push({ op: 'replace', id, node: next });
      return;
    }

    // Table row-level diff when possible
    if (prev.type === 'Table' && next.type === 'Table') {
      const rowOps = diffTableRows(prev, next);
      if (rowOps !== null) {
        if (rowOps.length === 0) return;
        collected.push(...rowOps);
        return;
      }
      collected.push({ op: 'replace', id: next.id, node: next });
      return;
    }

    const prevKids = prev.children ?? [];
    const nextKids = next.children ?? [];
    const allPrevKeyed = prevKids.every((c) => typeof c.id === 'string');
    const allNextKeyed = nextKids.every((c) => typeof c.id === 'string');
    const propsOrTypeChanged = prev.type !== next.type || !sameProps(prev.props, next.props);

    if (propsOrTypeChanged || !allPrevKeyed || !allNextKeyed) {
      collected.push({ op: 'replace', id: next.id, node: next });
      return;
    }

    const prevIds = prevKids.map((c) => c.id!);
    const nextIds = nextKids.map((c) => c.id!);
    if (!relativeOrderPreserved(prevIds, nextIds)) {
      collected.push({ op: 'replace', id: next.id, node: next });
      return;
    }

    const prevMap = indexChildren(prevKids);
    const nextMap = indexChildren(nextKids);

    const toRemove: string[] = [];
    for (const id of prevMap.keys()) {
      if (!nextMap.has(id)) toRemove.push(id);
    }
    toRemove.sort((a, b) => (prevMap.get(b)?.index ?? 0) - (prevMap.get(a)?.index ?? 0));
    for (const id of toRemove) {
      collected.push({ op: 'remove', id });
    }

    for (let i = 0; i < nextKids.length; i++) {
      const child = nextKids[i]!;
      const id = child.id!;
      const prior = prevMap.get(id);
      if (prior === undefined) {
        collected.push({ op: 'insert', parentId: next.id, index: i, node: child });
      } else {
        diffNode(prior.node, child);
      }
    }
  };

  diffNode(before, after);

  if (collected.length === 0 || collected.length > MAX_PATCH_OPS) {
    return rootReplace(before, after);
  }

  return { ops: collected };
}

/**
 * Apply patch and verify the result canonically equals `after`.
 */
export function verifyPatchRoundTrip(before: UiNode, after: UiNode, patch: UiPatch): boolean {
  if (patch.ops.length === 0) return false;
  const applied = applyPatch(before, patch, { skipSerializedSize: true });
  if (!applied.ok || applied.tree === undefined) return false;
  return canonicalizeTree(applied.tree) === canonicalizeTree(after);
}

/** Diff then verify; falls back to root replace if needed. */
export function diffTreesVerified(before: UiNode, after: UiNode): UiPatch {
  const patch = diffTrees(before, after);
  if (verifyPatchRoundTrip(before, after, patch)) return patch;
  const fallback = rootReplace(before, after);
  if (!verifyPatchRoundTrip(before, after, fallback)) {
    throw authoringError('Patch round-trip verification failed');
  }
  return fallback;
}
