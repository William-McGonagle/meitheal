import { z } from 'zod';
import { resolveTableRowKey, tableRowSchema } from './components.js';
import { MAX_PATCH_OPS } from './limits.js';
import { uiNodeStructuralSchema, type UiNode } from './tree.js';
import { validateUiTree, type UiDiagnostic, type ValidateUiTreeOptions } from './validate.js';

export const patchOpReplaceSchema = z
  .object({
    op: z.literal('replace'),
    id: z.string().min(1).max(64),
    node: uiNodeStructuralSchema,
  })
  .strict();

export const patchOpInsertSchema = z
  .object({
    op: z.literal('insert'),
    parentId: z.string().min(1).max(64),
    index: z.number().int().min(0).max(10_000),
    node: uiNodeStructuralSchema,
  })
  .strict();

export const patchOpRemoveSchema = z
  .object({
    op: z.literal('remove'),
    id: z.string().min(1).max(64),
  })
  .strict();

/** Additive 1.1 row-level table ops — existing replace/insert/remove remain valid. */
export const patchOpReplaceRowSchema = z
  .object({
    op: z.literal('replaceRow'),
    tableId: z.string().min(1).max(64),
    rowKey: z.string().min(1).max(64),
    row: tableRowSchema,
  })
  .strict();

export const patchOpInsertRowSchema = z
  .object({
    op: z.literal('insertRow'),
    tableId: z.string().min(1).max(64),
    index: z.number().int().min(0).max(10_000),
    row: tableRowSchema,
  })
  .strict();

export const patchOpRemoveRowSchema = z
  .object({
    op: z.literal('removeRow'),
    tableId: z.string().min(1).max(64),
    rowKey: z.string().min(1).max(64),
  })
  .strict();

export const patchOpSchema = z.discriminatedUnion('op', [
  patchOpReplaceSchema,
  patchOpInsertSchema,
  patchOpRemoveSchema,
  patchOpReplaceRowSchema,
  patchOpInsertRowSchema,
  patchOpRemoveRowSchema,
]);

export type PatchOp = z.infer<typeof patchOpSchema>;

export const patchSchema = z
  .object({
    ops: z.array(patchOpSchema).min(1).max(MAX_PATCH_OPS),
  })
  .strict();

export type UiPatch = z.infer<typeof patchSchema>;

export interface ApplyPatchResult {
  readonly ok: boolean;
  readonly tree?: UiNode;
  readonly diagnostics: readonly UiDiagnostic[];
}

function cloneNode(node: UiNode): UiNode {
  const children = node.children?.map(cloneNode);
  const base: UiNode = {
    type: node.type,
    props: { ...node.props },
  };
  const withId = node.id !== undefined ? { ...base, id: node.id } : base;
  return children !== undefined ? { ...withId, children } : withId;
}

interface MutableNode {
  id?: string;
  type: string;
  props: Record<string, unknown>;
  children?: MutableNode[];
}

function toMutable(node: UiNode): MutableNode {
  const children = node.children?.map(toMutable);
  const out: MutableNode = {
    type: node.type,
    props: { ...node.props },
  };
  if (node.id !== undefined) out.id = node.id;
  if (children !== undefined) out.children = children;
  return out;
}

function findById(
  root: MutableNode,
  id: string,
): { parent: MutableNode | null; index: number; node: MutableNode } | null {
  if (root.id === id) return { parent: null, index: -1, node: root };

  const stack: Array<{ parent: MutableNode; index: number }> = [];
  if (root.children) {
    for (let i = 0; i < root.children.length; i++) {
      stack.push({ parent: root, index: i });
    }
  }

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    const node = frame.parent.children?.[frame.index];
    if (node === undefined) continue;
    if (node.id === id) return { parent: frame.parent, index: frame.index, node };
    if (node.children) {
      for (let i = 0; i < node.children.length; i++) {
        stack.push({ parent: node, index: i });
      }
    }
  }
  return null;
}

function tableRows(node: MutableNode): Record<string, unknown>[] | null {
  if (node.type !== 'Table') return null;
  const rows = node.props['rows'];
  if (!Array.isArray(rows)) return null;
  return rows as Record<string, unknown>[];
}

function tableRowKeyColumn(node: MutableNode): string | undefined {
  const rk = node.props['rowKey'];
  return typeof rk === 'string' ? rk : undefined;
}

function findRowIndex(
  rows: Record<string, unknown>[],
  rowKey: string,
  rowKeyColumn: string | undefined,
): number {
  for (let i = 0; i < rows.length; i++) {
    const key = resolveTableRowKey(rows[i]!, rowKeyColumn);
    if (key === rowKey) return i;
  }
  return -1;
}

/**
 * Pure patch application keyed by stable node ids (and table row keys for row ops).
 * Result is always re-validated; patches cannot smuggle invalid nodes.
 */
export function applyPatch(
  tree: UiNode,
  patch: UiPatch,
  options: ValidateUiTreeOptions = {},
): ApplyPatchResult {
  const parsed = patchSchema.safeParse(patch);
  if (!parsed.success) {
    return {
      ok: false,
      diagnostics: [
        {
          path: '$',
          code: 'INVALID_TREE',
          message: 'Patch failed schema validation',
        },
      ],
    };
  }

  const root = toMutable(cloneNode(tree));
  const diagnostics: UiDiagnostic[] = [];

  for (const op of parsed.data.ops) {
    if (op.op === 'replace') {
      const found = findById(root, op.id);
      if (!found) {
        diagnostics.push({
          path: `$/patch/replace/${op.id}`,
          code: 'INVALID_TREE',
          message: `No node with id "${op.id}"`,
        });
        continue;
      }
      const next = toMutable(op.node as UiNode);
      if (found.parent === null) {
        // Replace root in place
        if (next.id !== undefined) root.id = next.id;
        else delete root.id;
        root.type = next.type;
        root.props = next.props;
        if (next.children !== undefined) root.children = next.children;
        else delete root.children;
      } else if (found.parent.children) {
        found.parent.children[found.index] = next;
      }
    } else if (op.op === 'insert') {
      const found = findById(root, op.parentId);
      if (!found) {
        diagnostics.push({
          path: `$/patch/insert/${op.parentId}`,
          code: 'INVALID_TREE',
          message: `No parent with id "${op.parentId}"`,
        });
        continue;
      }
      const parent = found.node;
      if (!parent.children) parent.children = [];
      const idx = Math.min(op.index, parent.children.length);
      parent.children.splice(idx, 0, toMutable(op.node as UiNode));
    } else if (op.op === 'remove') {
      const found = findById(root, op.id);
      if (!found) {
        diagnostics.push({
          path: `$/patch/remove/${op.id}`,
          code: 'INVALID_TREE',
          message: `No node with id "${op.id}"`,
        });
        continue;
      }
      if (found.parent === null) {
        diagnostics.push({
          path: `$/patch/remove/${op.id}`,
          code: 'INVALID_TREE',
          message: 'Cannot remove the root node',
        });
        continue;
      }
      found.parent.children?.splice(found.index, 1);
    } else if (op.op === 'replaceRow') {
      const found = findById(root, op.tableId);
      if (!found) {
        diagnostics.push({
          path: `$/patch/replaceRow/${op.tableId}`,
          code: 'INVALID_TREE',
          message: `No table with id "${op.tableId}"`,
        });
        continue;
      }
      const rows = tableRows(found.node);
      if (rows === null) {
        diagnostics.push({
          path: `$/patch/replaceRow/${op.tableId}`,
          code: 'INVALID_TREE',
          message: `Node "${op.tableId}" is not a Table`,
        });
        continue;
      }
      const col = tableRowKeyColumn(found.node);
      const idx = findRowIndex(rows, op.rowKey, col);
      if (idx < 0) {
        diagnostics.push({
          path: `$/patch/replaceRow/${op.tableId}`,
          code: 'ROW_KEY',
          message: `No row with key "${op.rowKey}"`,
        });
        continue;
      }
      rows[idx] = { ...op.row };
      found.node.props = { ...found.node.props, rows: [...rows] };
    } else if (op.op === 'insertRow') {
      const found = findById(root, op.tableId);
      if (!found) {
        diagnostics.push({
          path: `$/patch/insertRow/${op.tableId}`,
          code: 'INVALID_TREE',
          message: `No table with id "${op.tableId}"`,
        });
        continue;
      }
      const rows = tableRows(found.node);
      if (rows === null) {
        diagnostics.push({
          path: `$/patch/insertRow/${op.tableId}`,
          code: 'INVALID_TREE',
          message: `Node "${op.tableId}" is not a Table`,
        });
        continue;
      }
      const idx = Math.min(op.index, rows.length);
      const nextRows = [...rows];
      nextRows.splice(idx, 0, { ...op.row });
      found.node.props = { ...found.node.props, rows: nextRows };
    } else if (op.op === 'removeRow') {
      const found = findById(root, op.tableId);
      if (!found) {
        diagnostics.push({
          path: `$/patch/removeRow/${op.tableId}`,
          code: 'INVALID_TREE',
          message: `No table with id "${op.tableId}"`,
        });
        continue;
      }
      const rows = tableRows(found.node);
      if (rows === null) {
        diagnostics.push({
          path: `$/patch/removeRow/${op.tableId}`,
          code: 'INVALID_TREE',
          message: `Node "${op.tableId}" is not a Table`,
        });
        continue;
      }
      const col = tableRowKeyColumn(found.node);
      const idx = findRowIndex(rows, op.rowKey, col);
      if (idx < 0) {
        diagnostics.push({
          path: `$/patch/removeRow/${op.tableId}`,
          code: 'ROW_KEY',
          message: `No row with key "${op.rowKey}"`,
        });
        continue;
      }
      const nextRows = [...rows];
      nextRows.splice(idx, 1);
      found.node.props = { ...found.node.props, rows: nextRows };
    }
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }

  const resultTree = root as UiNode;
  const validation = validateUiTree(resultTree, options);
  if (!validation.ok) {
    return { ok: false, diagnostics: validation.diagnostics };
  }
  return { ok: true, tree: resultTree, diagnostics: [] };
}
