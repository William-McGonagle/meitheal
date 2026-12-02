import { nodeIdSchema, type UiNode } from '@meitheal/ui-protocol';
import { authoringError } from './errors.js';
import { assertChildrenBound, assertNoPollution } from './safe.js';

export interface NodeOptions {
  readonly id?: string;
  readonly children?: readonly UiNode[];
}

/** Build a protocol node; validates id / children bounds and freezes shallowly. */
export function createNode(
  type: string,
  props: Record<string, unknown>,
  options: NodeOptions = {},
): UiNode {
  assertNoPollution(props, `${type}.props`);
  assertChildrenBound(options.children, type);

  let id: string | undefined;
  if (options.id !== undefined) {
    const parsed = nodeIdSchema.safeParse(options.id);
    if (!parsed.success) {
      throw authoringError(`${type}: invalid node id`, { id: options.id });
    }
    id = parsed.data;
  }

  const node: UiNode = {
    type,
    props: Object.freeze({ ...props }),
    ...(id !== undefined ? { id } : {}),
    ...(options.children !== undefined ? { children: Object.freeze([...options.children]) } : {}),
  };
  return Object.freeze(node);
}

/** Deep-freeze a tree for deterministic session snapshots (no mutation). */
export function freezeTree(node: UiNode): UiNode {
  const children = node.children?.map(freezeTree);
  const props = Object.freeze({ ...node.props });
  const out: UiNode = {
    type: node.type,
    props,
    ...(node.id !== undefined ? { id: node.id } : {}),
    ...(children !== undefined ? { children: Object.freeze(children) } : {}),
  };
  return Object.freeze(out);
}
