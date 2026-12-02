import type { JsonValue } from '@meitheal/contracts';
import {
  actionIdSchema,
  boundedJsonValueSchema,
  isInternalRoute,
  MAX_ROUTE_LENGTH,
  MAX_TOAST_LENGTH,
  toneTokenSchema,
  type ActionId,
  type ToneToken,
} from '@meitheal/ui-protocol';
import { z } from 'zod';
import { authoringError } from './errors.js';

/**
 * Declarative effects returned by action handlers.
 * The session never performs I/O — the host executes these.
 */
export type ViewEffect =
  | {
      readonly kind: 'invoke';
      readonly contractId: string;
      readonly input: JsonValue;
      readonly onResult: ActionId;
    }
  | {
      readonly kind: 'navigate';
      readonly to: string;
    }
  | {
      readonly kind: 'toast';
      readonly message: string;
      readonly tone?: ToneToken;
    }
  | {
      /**
       * Contribution → host request (Phase 11). Only valid from an extension view; the runner checks the
       * action against the slot's declared action contracts and the contribution's `actions` list.
       */
      readonly kind: 'hostAction';
      readonly actionId: ActionId;
      readonly args?: JsonValue;
    };

const contractIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-z][a-z0-9_-]{0,63}(\.[a-z][a-z0-9_-]{0,63}){0,7}$/);

export const invokeEffectSchema = z
  .object({
    kind: z.literal('invoke'),
    contractId: contractIdSchema,
    input: boundedJsonValueSchema,
    onResult: actionIdSchema,
  })
  .strict();

export const navigateEffectSchema = z
  .object({
    kind: z.literal('navigate'),
    to: z
      .string()
      .min(1)
      .max(MAX_ROUTE_LENGTH)
      .refine(isInternalRoute, 'must be an internal route'),
  })
  .strict();

export const toastEffectSchema = z
  .object({
    kind: z.literal('toast'),
    message: z.string().min(1).max(MAX_TOAST_LENGTH),
    tone: toneTokenSchema.optional(),
  })
  .strict();

export const hostActionEffectSchema = z
  .object({
    kind: z.literal('hostAction'),
    actionId: actionIdSchema,
    args: boundedJsonValueSchema.optional(),
  })
  .strict();

export const viewEffectSchema = z.discriminatedUnion('kind', [
  invokeEffectSchema,
  navigateEffectSchema,
  toastEffectSchema,
  hostActionEffectSchema,
]);

export function parseEffects(input: unknown): readonly ViewEffect[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    throw authoringError('effects must be an array');
  }
  const out: ViewEffect[] = [];
  for (const item of input) {
    const parsed = viewEffectSchema.safeParse(item);
    if (!parsed.success) {
      throw authoringError(`Invalid effect: ${parsed.error.message}`);
    }
    const effect = parsed.data;
    if (effect.kind === 'toast') {
      out.push(
        effect.tone === undefined
          ? { kind: 'toast', message: effect.message }
          : { kind: 'toast', message: effect.message, tone: effect.tone },
      );
    } else if (effect.kind === 'hostAction') {
      out.push(
        effect.args === undefined
          ? { kind: 'hostAction', actionId: effect.actionId }
          : { kind: 'hostAction', actionId: effect.actionId, args: effect.args },
      );
    } else {
      out.push(effect);
    }
  }
  return out;
}
