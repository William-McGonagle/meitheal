import type { Digest, ReleaseId } from '@meitheal/contracts';
import { newId } from '@meitheal/contracts';
import type { UiNode } from '@meitheal/ui-protocol';

export function cor(): string {
  return newId('cor');
}

export function rel(): ReleaseId {
  return newId('rel');
}

export const DIGEST_A =
  'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Digest;

export function pin() {
  return { artifactDigest: DIGEST_A, releaseId: rel() };
}

/** Seeded LCG for deterministic randomized tests. */
export function createPrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

export function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)]!;
}

export function randomText(rand: () => number, min = 1, max = 12): string {
  const n = min + Math.floor(rand() * (max - min + 1));
  let out = '';
  for (let i = 0; i < n; i++) {
    out += String.fromCharCode(97 + Math.floor(rand() * 26));
  }
  return out;
}

function randomKeyedTable(rand: () => number, id: string): UiNode {
  const rowCount = 1 + Math.floor(rand() * 3);
  const rows: Array<Record<string, string>> = [];
  for (let i = 0; i < rowCount; i++) {
    rows.push({ key: `r${i}`, name: randomText(rand) });
  }
  return {
    id,
    type: 'Table',
    props: {
      caption: 'T',
      columns: [{ key: 'name', header: 'Name' }],
      rows,
    },
  };
}

/** Generate a small valid keyed tree for diff property tests. */
export function randomTree(rand: () => number, depth = 0): UiNode {
  const id = `n${Math.floor(rand() * 1_000_000)}`;
  if (depth >= 3 || rand() < 0.35) {
    if (rand() < 0.2) return randomKeyedTable(rand, id);
    return {
      id,
      type: 'Text',
      props: { content: randomText(rand) },
    };
  }
  const count = 1 + Math.floor(rand() * 3);
  const children: UiNode[] = [];
  const used = new Set<string>();
  for (let i = 0; i < count; i++) {
    let child = randomTree(rand, depth + 1);
    // Ensure unique sibling ids
    let guard = 0;
    while (child.id !== undefined && used.has(child.id) && guard++ < 20) {
      child = { ...child, id: `${child.id}${guard}` };
    }
    if (child.id !== undefined) used.add(child.id);
    children.push(child);
  }
  const type = pick(rand, ['Box', 'Stack', 'VStack', 'Card', 'Grid'] as const);
  const props: Record<string, unknown> =
    type === 'Grid' ? { columns: (1 + Math.floor(rand() * 3)) as 1 | 2 | 3 } : {};
  return {
    id,
    type,
    props,
    children,
  };
}

export function mutateTree(rand: () => number, tree: UiNode): UiNode {
  const mode = rand();
  if (tree.type === 'Table' && Array.isArray(tree.props['rows']) && mode < 0.55) {
    const rows = (tree.props['rows'] as Array<Record<string, unknown>>).map((r) => ({ ...r }));
    if (rows.length === 0) {
      rows.push({ key: `r${Math.floor(rand() * 1000)}`, name: randomText(rand) });
    } else if (mode < 0.25 && rows.length > 1) {
      rows.pop();
    } else if (mode < 0.4) {
      rows.push({ key: `r${Math.floor(rand() * 1_000_000)}`, name: randomText(rand) });
    } else {
      const idx = Math.floor(rand() * rows.length);
      rows[idx] = { ...rows[idx]!, name: randomText(rand) };
    }
    return { ...tree, props: { ...tree.props, rows } };
  }
  if (tree.children && tree.children.length > 0 && mode < 0.4) {
    const idx = Math.floor(rand() * tree.children.length);
    const kids = [...tree.children];
    kids[idx] = mutateTree(rand, kids[idx]!);
    return { ...tree, children: kids };
  }
  if (tree.type === 'Text' && mode < 0.7) {
    return { ...tree, props: { content: randomText(rand) } };
  }
  if (tree.children && mode < 0.85) {
    const child: UiNode = {
      id: `x${Math.floor(rand() * 1_000_000)}`,
      type: 'Text',
      props: { content: randomText(rand) },
    };
    return { ...tree, children: [...(tree.children ?? []), child] };
  }
  if (tree.children && tree.children.length > 1) {
    const kids = tree.children.slice(0, -1);
    return { ...tree, children: kids };
  }
  return {
    ...tree,
    props: tree.type === 'Text' ? { content: randomText(rand) } : tree.props,
  };
}
