import type { JsonValue } from '@meitheal/contracts';
import {
  ACTION_ID_PATTERN,
  actionIdSchema,
  actionRefSchema,
  type ActionId,
  type ActionRef,
} from '@meitheal/ui-protocol';
import type { ZodType } from 'zod';
import { authoringError } from './errors.js';
import { assertNoPollution } from './safe.js';

/**
 * Typed action handle produced by {@link action}.
 * Serializes to a protocol `ActionRef` for node props (`onClick` / `onSubmit` / `onChange`).
 */
export interface ActionHandle<TPayload = unknown> {
  readonly id: ActionId;
  readonly payloadSchema: ZodType<TPayload>;
  /** Build an `ActionRef` optionally carrying static args. */
  ref(args?: TPayload extends undefined ? never : TPayload): ActionRef;
}

/**
 * Declare a typed action id with a Zod payload schema.
 * Action ids must match the protocol pattern (lowercase dotted slugs).
 */
export function action<TPayload>(
  id: string,
  payloadSchema: ZodType<TPayload>,
): ActionHandle<TPayload> {
  const parsed = actionIdSchema.safeParse(id);
  if (!parsed.success) {
    throw authoringError(`Invalid action id "${id}"`, {
      pattern: String(ACTION_ID_PATTERN),
    });
  }
  const actionId = parsed.data;
  return {
    id: actionId,
    payloadSchema,
    ref(args?: TPayload): ActionRef {
      if (args === undefined) {
        return { action: actionId };
      }
      if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
        assertNoPollution(args as Record<string, unknown>, `action(${actionId}).args`);
      }
      const checked = payloadSchema.safeParse(args);
      if (!checked.success) {
        throw authoringError(`Invalid args for action "${actionId}"`, {
          issues: checked.error.issues.map((i) => i.message),
        });
      }
      const ref = { action: actionId, args: checked.data as JsonValue };
      const wire = actionRefSchema.safeParse(ref);
      if (!wire.success) {
        throw authoringError(`Action ref rejected by protocol for "${actionId}"`);
      }
      return wire.data;
    },
  };
}

/** Coerce an ActionHandle or ActionRef into a wire ActionRef. */
export function toActionRef(value: ActionHandle | ActionRef | undefined): ActionRef | undefined {
  if (value === undefined) return undefined;
  if ('ref' in value && typeof value.ref === 'function') {
    return (value as ActionHandle).ref();
  }
  const parsed = actionRefSchema.safeParse(value);
  if (!parsed.success) {
    throw authoringError('Invalid action reference');
  }
  return parsed.data;
}
