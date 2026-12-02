import { z } from 'zod';
import { componentTypeSchema } from './components.js';
import { MAX_NODE_ID_LENGTH } from './limits.js';

export const nodeIdSchema = z
  .string()
  .min(1)
  .max(MAX_NODE_ID_LENGTH)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, 'invalid node id');

export type NodeId = z.infer<typeof nodeIdSchema>;

/**
 * JSON-serializable UI tree node.
 * `type` is closed-registry; `props` are validated per component; children are nested nodes.
 * Actions are referenced by id in props (e.g. onClick), never as code.
 */
export interface UiNode {
  readonly id?: string | undefined;
  readonly type: string;
  readonly props: Record<string, unknown>;
  readonly children?: readonly UiNode[] | undefined;
}

/**
 * Structural shape only — semantic validation lives in validateUiTree.
 * Kept permissive so hostile input never throws inside zod before we collect diagnostics.
 */
export const uiNodeStructuralSchema: z.ZodType<UiNode> = z.lazy(() =>
  z
    .object({
      id: nodeIdSchema.optional(),
      type: z.string().min(1).max(64),
      props: z.record(z.string(), z.unknown()),
      children: z.array(uiNodeStructuralSchema).optional(),
    })
    .strict(),
) as z.ZodType<UiNode>;

export const uiTreeSchema = uiNodeStructuralSchema;
export type UiTree = UiNode;

/** Narrow a string to a known component type without throwing. */
export function isKnownComponentType(type: string): type is z.infer<typeof componentTypeSchema> {
  return componentTypeSchema.safeParse(type).success;
}
