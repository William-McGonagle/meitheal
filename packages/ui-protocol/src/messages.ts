import { CorrelationId, wireErrorSchema } from '@meitheal/contracts';
import { z } from 'zod';
import { actionIdSchema, boundedJsonValueSchema, isBoundedJsonValue } from './action-ref.js';
import {
  MAX_FORM_FIELDS,
  MAX_ROUTE_LENGTH,
  MAX_STRING_LENGTH,
  MAX_TOAST_LENGTH,
} from './limits.js';
import { patchSchema } from './patch.js';
import { isInternalRoute } from './text.js';
import { uiTreeSchema } from './tree.js';
import { UI_PROTOCOL_VERSION } from './version.js';
import { toneTokenSchema } from './tokens.js';

/** Monotonically increasing UI state version (non-negative integer). */
export const stateVersionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export type StateVersion = z.infer<typeof stateVersionSchema>;

export interface StateVersionCheck {
  readonly ok: boolean;
  readonly reason?: 'stale' | 'duplicate' | 'invalid';
}

/**
 * Accept a response only when `incoming` is strictly greater than `lastAccepted`.
 * Stale and duplicate versions are rejected.
 */
export function checkStateVersion(lastAccepted: number, incoming: unknown): StateVersionCheck {
  if (typeof incoming !== 'number' || !Number.isInteger(incoming) || incoming < 0) {
    return { ok: false, reason: 'invalid' };
  }
  if (incoming < lastAccepted) return { ok: false, reason: 'stale' };
  if (incoming === lastAccepted) return { ok: false, reason: 'duplicate' };
  return { ok: true };
}

const formStateSchema = z
  .record(z.string().max(64), boundedJsonValueSchema)
  .refine((obj) => Object.keys(obj).length <= MAX_FORM_FIELDS, 'too many form fields');

const internalRouteSchema = z
  .string()
  .min(1)
  .max(MAX_ROUTE_LENGTH)
  .refine(isInternalRoute, 'must be an internal route');

// ---- host → app --------------------------------------------------------------

export const hostMountEventSchema = z
  .object({
    type: z.literal('mount'),
    correlationId: CorrelationId,
    protocolVersion: z.literal(UI_PROTOCOL_VERSION).or(z.string().max(64)),
    route: internalRouteSchema.optional(),
    params: boundedJsonValueSchema.optional(),
  })
  .strict();

export const hostActionEventSchema = z
  .object({
    type: z.literal('action'),
    correlationId: CorrelationId,
    actionId: actionIdSchema,
    args: boundedJsonValueSchema.optional(),
    formState: formStateSchema.optional(),
    stateVersion: stateVersionSchema,
  })
  .strict();

export const hostInputChangeEventSchema = z
  .object({
    type: z.literal('inputChange'),
    correlationId: CorrelationId,
    nodeId: z.string().min(1).max(64),
    name: z.string().min(1).max(64),
    value: boundedJsonValueSchema,
    stateVersion: stateVersionSchema,
  })
  .strict();

export const hostUnmountEventSchema = z
  .object({
    type: z.literal('unmount'),
    correlationId: CorrelationId,
  })
  .strict();

export const hostToAppEventSchema = z.discriminatedUnion('type', [
  hostMountEventSchema,
  hostActionEventSchema,
  hostInputChangeEventSchema,
  hostUnmountEventSchema,
]);

export type HostToAppEvent = z.infer<typeof hostToAppEventSchema>;

// ---- app → host --------------------------------------------------------------

export const appRenderMessageSchema = z
  .object({
    type: z.literal('render'),
    correlationId: CorrelationId,
    tree: uiTreeSchema,
    stateVersion: stateVersionSchema,
  })
  .strict();

export const appPatchMessageSchema = z
  .object({
    type: z.literal('patch'),
    correlationId: CorrelationId,
    patch: patchSchema,
    stateVersion: stateVersionSchema,
  })
  .strict();

export const appNavigateMessageSchema = z
  .object({
    type: z.literal('navigate'),
    correlationId: CorrelationId,
    route: internalRouteSchema,
    stateVersion: stateVersionSchema,
  })
  .strict();

export const appToastMessageSchema = z
  .object({
    type: z.literal('toast'),
    correlationId: CorrelationId,
    message: z.string().min(1).max(MAX_TOAST_LENGTH),
    tone: toneTokenSchema.optional(),
    stateVersion: stateVersionSchema,
  })
  .strict();

export const appErrorMessageSchema = z
  .object({
    type: z.literal('error'),
    correlationId: CorrelationId,
    error: wireErrorSchema,
    stateVersion: stateVersionSchema.optional(),
  })
  .strict();

export const appToHostMessageSchema = z.discriminatedUnion('type', [
  appRenderMessageSchema,
  appPatchMessageSchema,
  appNavigateMessageSchema,
  appToastMessageSchema,
  appErrorMessageSchema,
]);

export type AppToHostMessage = z.infer<typeof appToHostMessageSchema>;

export function parseHostToAppEvent(input: unknown):
  | {
      ok: true;
      value: HostToAppEvent;
    }
  | {
      ok: false;
      error: string;
    } {
  const result = hostToAppEventSchema.safeParse(input);
  if (!result.success) return { ok: false, error: result.error.message };
  return { ok: true, value: result.data };
}

export function parseAppToHostMessage(input: unknown):
  | {
      ok: true;
      value: AppToHostMessage;
    }
  | {
      ok: false;
      error: string;
    } {
  const result = appToHostMessageSchema.safeParse(input);
  if (!result.success) return { ok: false, error: result.error.message };
  // Extra depth/size guard for form-like payloads already in schemas
  if (result.data.type === 'render' && !isBoundedJsonValue(result.data.tree.props)) {
    // props are validated later by validateUiTree; structural parse succeeded
  }
  return { ok: true, value: result.data };
}

/** Re-export for callers that need the string length constant in message contexts. */
export { MAX_STRING_LENGTH };
