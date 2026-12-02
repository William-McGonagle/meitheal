import type { JsonValue } from '@meitheal/contracts';
import type { ActionId, UiNode } from '@meitheal/ui-protocol';
import { actionIdSchema } from '@meitheal/ui-protocol';
import type { ZodType } from 'zod';
import { z } from 'zod';
import { authoringError } from './errors.js';
import type { ViewEffect } from './effects.js';
import { parseEffects } from './effects.js';
import { assertNoPollution } from './safe.js';

export interface ViewRenderContext {
  /** Declared action ids for this view (for render-time checks). */
  readonly actionIds: ReadonlySet<ActionId>;
}

export interface ActionHandlerResult<S> {
  readonly state: S;
  readonly effects?: readonly ViewEffect[];
}

export interface ViewActionDef<S, P = unknown> {
  readonly payload: ZodType<P>;
  readonly handler: (state: S, payload: P) => ActionHandlerResult<S>;
}

/**
 * Loose action entry for `defineView` input.
 * Method-syntax `handler` is bivariant so concrete payload types typecheck.
 */
export interface ViewActionInput<S> {
  readonly payload: ZodType<unknown>;
  handler(state: S, payload: never): ActionHandlerResult<S>;
}

export interface DefineViewInput<S extends Record<string, unknown>> {
  readonly id: string;
  readonly version: string;
  readonly initialState: S;
  /**
   * Derive the initial state from the mount context (interface page implementations receive the
   * validated, adapter-normalised interface context). Must be pure; runs on every mount.
   */
  readonly initialize?: (context: ViewContext, base: S) => S;
  /**
   * Action id to run once during {@link createViewSession} mount (after initialize).
   * Use for auto-load: return invoke effects; the runner applies them before the client sees the tree.
   */
  readonly mountAction?: string;
  readonly render: (state: S, ctx: ViewRenderContext) => UiNode;
  readonly actions: { readonly [actionId: string]: ViewActionInput<S> };
}

/** Mount context handed to {@link DefineViewInput.initialize}; plain bounded JSON. */
export type ViewContext = { readonly [key: string]: JsonValue };

export interface DefinedView<S extends Record<string, unknown>> {
  readonly id: string;
  readonly version: string;
  readonly initialState: S;
  readonly initialize?: (context: ViewContext, base: S) => S;
  readonly mountAction?: ActionId;
  readonly render: (state: S, ctx: ViewRenderContext) => UiNode;
  readonly actions: ReadonlyMap<
    ActionId,
    {
      readonly payload: ZodType<unknown>;
      readonly handler: (state: S, payload: unknown) => ActionHandlerResult<S>;
    }
  >;
  readonly actionIds: ReadonlySet<ActionId>;
}

const viewIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z][a-z0-9_-]{0,63}(\.[a-z][a-z0-9_-]{0,63}){0,7}$/);

const versionSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/);

/**
 * Define a pure server-side view: serializable state, registered actions, render → protocol tree.
 * Handlers must be pure; return declarative {@link ViewEffect}s for the host.
 */
export function defineView<S extends Record<string, unknown>>(
  input: DefineViewInput<S>,
): DefinedView<S> {
  const idParsed = viewIdSchema.safeParse(input.id);
  if (!idParsed.success) {
    throw authoringError(`Invalid view id "${input.id}"`);
  }
  const versionParsed = versionSchema.safeParse(input.version);
  if (!versionParsed.success) {
    throw authoringError(`Invalid view version "${input.version}"`);
  }
  if (input.initialState === null || typeof input.initialState !== 'object') {
    throw authoringError('initialState must be a plain object');
  }
  assertNoPollution(input.initialState as Record<string, unknown>, 'initialState');

  const actions = new Map<
    ActionId,
    {
      readonly payload: ZodType<unknown>;
      readonly handler: (state: S, payload: unknown) => ActionHandlerResult<S>;
    }
  >();

  for (const [rawId, def] of Object.entries(input.actions)) {
    const aid = actionIdSchema.safeParse(rawId);
    if (!aid.success) {
      throw authoringError(`Invalid action id "${rawId}" in view "${input.id}"`);
    }
    if (actions.has(aid.data)) {
      throw authoringError(`Duplicate action id "${rawId}"`);
    }
    const actionDef = def;
    actions.set(aid.data, {
      payload: actionDef.payload,
      handler: (state, payload) => {
        const result = actionDef.handler(state, payload as never);
        if (result.effects !== undefined) {
          parseEffects(result.effects);
        }
        assertNoPollution(result.state as Record<string, unknown>, 'handler.state');
        return result;
      },
    });
  }

  let mountAction: ActionId | undefined;
  if (input.mountAction !== undefined) {
    const mid = actionIdSchema.safeParse(input.mountAction);
    if (!mid.success) {
      throw authoringError(`Invalid mountAction "${input.mountAction}"`);
    }
    if (!actions.has(mid.data)) {
      throw authoringError(`mountAction "${input.mountAction}" is not a declared action`);
    }
    mountAction = mid.data;
  }

  return {
    id: idParsed.data,
    version: versionParsed.data,
    initialState: input.initialState,
    ...(input.initialize !== undefined ? { initialize: input.initialize } : {}),
    ...(mountAction !== undefined ? { mountAction } : {}),
    render: input.render,
    actions,
    actionIds: new Set(actions.keys()),
  };
}

export type { JsonValue };
