/**
 * Validate outgoing UI trees/patches before they leave the runner.
 *
 * Severity policy (documented for hosts):
 * - Mount: invalid or oversized tree → INTERNAL; session is never kept (closed immediately).
 * - Action patches/snapshot: invalid or oversized → INTERNAL; session is closed (state untrusted).
 * - Optional toast/navigate: invalid values are stripped; valid patches still returned.
 * - Child protocol shape errors → INTERNAL; session closed.
 */

import { PlatformError, isJsonValue, type JsonValue } from '@meitheal/contracts';
import {
  isInternalRoute,
  MAX_TOAST_LENGTH,
  patchSchema,
  toneTokenSchema,
  validateUiTree,
  type UiNode,
  type UiPatch,
} from '@meitheal/ui-protocol';

export type UiValidateSeverity = 'close_session' | 'strip_optional';

export interface ValidatedTree {
  readonly tree: UiNode;
}

export interface ValidatedPatch {
  readonly patch: UiPatch;
}

export interface ValidatedToast {
  readonly message: string;
  readonly tone?: string;
}

export function assertValidOutgoingTree(raw: unknown, correlationId?: string): ValidatedTree {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PlatformError('INTERNAL', 'Child returned a non-object UI tree', {
      ...(correlationId !== undefined ? { correlationId } : {}),
      details: { severity: 'close_session' satisfies UiValidateSeverity },
    });
  }
  if (!isJsonValue(raw)) {
    throw new PlatformError('INTERNAL', 'Child returned a non-JSON UI tree', {
      ...(correlationId !== undefined ? { correlationId } : {}),
      details: { severity: 'close_session' satisfies UiValidateSeverity },
    });
  }
  const result = validateUiTree(raw as unknown as UiNode);
  if (!result.ok) {
    throw new PlatformError('INTERNAL', 'Child returned an invalid or oversized UI tree', {
      ...(correlationId !== undefined ? { correlationId } : {}),
      details: {
        severity: 'close_session' satisfies UiValidateSeverity,
        diagnostics: result.diagnostics.slice(0, 12).map((d) => ({
          code: d.code,
          path: d.path,
          message: d.message,
        })),
      },
    });
  }
  return { tree: raw as unknown as UiNode };
}

export function assertValidOutgoingPatch(raw: unknown, correlationId?: string): ValidatedPatch {
  const parsed = patchSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PlatformError('INTERNAL', 'Child returned an invalid UI patch', {
      ...(correlationId !== undefined ? { correlationId } : {}),
      details: {
        severity: 'close_session' satisfies UiValidateSeverity,
        issues: parsed.error.issues.slice(0, 12).map((i) => i.message),
      },
    });
  }
  // Patch ops are validated structurally by patchSchema / uiNodeStructuralSchema.
  // Do not run full-tree validateUiTree on isolated replace/insert nodes: form controls
  // are valid only in Form context and would false-fail FORM_CONTEXT here.
  return { patch: parsed.data };
}

export function sanitizeToast(raw: unknown): ValidatedToast | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec['message'] !== 'string') return undefined;
  if (rec['message'].length === 0 || rec['message'].length > MAX_TOAST_LENGTH) return undefined;
  if (rec['tone'] === undefined) {
    return { message: rec['message'] };
  }
  const tone = toneTokenSchema.safeParse(rec['tone']);
  if (!tone.success) return { message: rec['message'] };
  return { message: rec['message'], tone: tone.data };
}

export function sanitizeNavigate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (!isInternalRoute(raw)) return undefined;
  return raw;
}

export function treeAsJson(tree: UiNode): JsonValue {
  return tree as unknown as JsonValue;
}

export function patchAsJson(patch: UiPatch): JsonValue {
  return patch as unknown as JsonValue;
}
