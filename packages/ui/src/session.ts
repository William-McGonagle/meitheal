import type { Digest, JsonValue, ReleaseId } from '@meitheal/contracts';
import {
  CorrelationId,
  digestSchema,
  PlatformError,
  ReleaseId as ReleaseIdSchema,
} from '@meitheal/contracts';
import {
  actionIdSchema,
  boundedJsonValueSchema,
  hostActionEventSchema,
  hostInputChangeEventSchema,
  MAX_FORM_FIELDS,
  stateVersionSchema,
  validateUiTree,
  type ActionId,
  type UiNode,
  type UiPatch,
} from '@meitheal/ui-protocol';
import { z } from 'zod';
import { assignMissingIds } from './assign-ids.js';
import { writeBoundValue } from './bind.js';
import { diffTreesVerified } from './diff.js';
import { authoringError } from './errors.js';
import type { ViewEffect } from './effects.js';
import { freezeTree } from './node.js';
import { assertNoPollution, POLLUTION_KEYS } from './safe.js';
import type { DefinedView, ViewContext } from './view.js';

export interface Clock {
  now(): number;
}

export interface ViewSessionPin {
  readonly artifactDigest: Digest;
  readonly releaseId: ReleaseId;
}

export interface CreateViewSessionOptions {
  readonly sessionId: string;
  readonly pinned: ViewSessionPin;
  /** Session time-to-live in milliseconds. Default 30 minutes. */
  readonly ttlMs?: number;
  /** Injected clock for expiry tests. Defaults to `Date.now`. */
  readonly clock?: Clock;
  /** Mount context for views that declare `initialize` (interface page implementations). */
  readonly context?: ViewContext;
}

export type SessionStatus = 'pending' | 'mounted' | 'unmounted' | 'expired';

export interface SessionMountResult {
  readonly type: 'render';
  readonly correlationId: string;
  readonly tree: UiNode;
  readonly stateVersion: number;
  readonly effects: readonly ViewEffect[];
}

export interface SessionPatchResult {
  readonly type: 'patch';
  readonly correlationId: string;
  readonly patch: UiPatch;
  readonly stateVersion: number;
  readonly effects: readonly ViewEffect[];
  readonly replayed: boolean;
}

export interface SessionResyncResult {
  readonly type: 'resync';
  readonly correlationId: string;
  readonly tree: UiNode;
  readonly stateVersion: number;
  readonly reason: 'stale' | 'recovery';
}

export interface SessionErrorResult {
  readonly type: 'error';
  readonly correlationId: string;
  readonly error: PlatformError;
  readonly stateVersion?: number;
}

export type SessionDispatchResult = SessionPatchResult | SessionResyncResult | SessionErrorResult;

export interface DispatchActionInput {
  readonly correlationId: string;
  readonly actionId: string;
  readonly args?: JsonValue;
  readonly formState?: Record<string, JsonValue>;
  /** Client's last acknowledged sequence; must equal current for apply. */
  readonly stateVersion: number;
}

export interface InputChangeInput {
  readonly correlationId: string;
  readonly nodeId: string;
  readonly name: string;
  readonly value: JsonValue;
  readonly stateVersion: number;
}

export interface ViewSession<S extends Record<string, unknown>> {
  readonly sessionId: string;
  readonly pinned: ViewSessionPin;
  readonly viewId: string;
  readonly viewVersion: string;
  status(): SessionStatus;
  sequence(): number;
  state(): Readonly<S>;
  tree(): UiNode | undefined;
  mount(correlationId: string): SessionMountResult | SessionErrorResult;
  dispatch(input: DispatchActionInput): SessionDispatchResult;
  inputChange(input: InputChangeInput): SessionDispatchResult;
  unmount(correlationId: string): void;
}

interface ReplayEntry {
  readonly result: SessionPatchResult;
}

const DEFAULT_TTL_MS = 30 * 60 * 1000;

const sessionIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);

/**
 * Pure view session state machine: mount → dispatch/inputChange → unmount.
 * Deduplicates by correlation id; stale sequences trigger resync snapshots.
 * Never performs I/O — effects are returned for the host.
 */
export function createViewSession<S extends Record<string, unknown>>(
  view: DefinedView<S>,
  options: CreateViewSessionOptions,
): ViewSession<S> {
  const sessionIdParsed = sessionIdSchema.safeParse(options.sessionId);
  if (!sessionIdParsed.success) {
    throw authoringError('Invalid sessionId');
  }
  const digestParsed = digestSchema.safeParse(options.pinned.artifactDigest);
  if (!digestParsed.success) {
    throw authoringError('Invalid artifactDigest');
  }
  const releaseParsed = ReleaseIdSchema.safeParse(options.pinned.releaseId);
  if (!releaseParsed.success) {
    throw authoringError('Invalid releaseId');
  }

  const clock: Clock = options.clock ?? { now: () => Date.now() };
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const createdAt = clock.now();
  const expiresAt = createdAt + ttlMs;

  let status: SessionStatus = 'pending';
  let sequence = 0;
  const context: ViewContext = options.context ?? {};
  if (options.context !== undefined) {
    assertNoPollution(options.context as Record<string, unknown>, 'context');
  }
  const startState = (): S => {
    const base = structuredCloneSafe(view.initialState);
    if (view.initialize === undefined) return base;
    const next = view.initialize(structuredCloneSafe(context), base);
    assertNoPollution(next as Record<string, unknown>, 'initialize.state');
    return structuredCloneSafe(next);
  };
  let state: S = structuredCloneSafe(view.initialState);
  let currentTree: UiNode | undefined;
  const replays = new Map<string, ReplayEntry>();

  const pinned: ViewSessionPin = {
    artifactDigest: digestParsed.data,
    releaseId: releaseParsed.data,
  };

  const ctx = { actionIds: view.actionIds };

  function ensureActive(correlationId: string): SessionErrorResult | undefined {
    if (status === 'unmounted') {
      return err(correlationId, 'INVALID_REQUEST', 'Session is unmounted');
    }
    if (status === 'expired' || clock.now() >= expiresAt) {
      status = 'expired';
      return err(correlationId, 'DEADLINE_EXCEEDED', 'Session expired');
    }
    return undefined;
  }

  function renderTree(s: S): UiNode {
    const raw = view.render(s, ctx);
    const withIds = assignMissingIds(raw);
    const frozen = freezeTree(withIds);
    const validation = validateUiTree(frozen, {
      declaredActions: view.actionIds as ReadonlySet<string>,
      skipSerializedSize: true,
    });
    if (!validation.ok) {
      throw authoringError('render() produced an invalid UI tree', {
        diagnostics: validation.diagnostics.slice(0, 20),
      });
    }
    return frozen;
  }

  return {
    sessionId: sessionIdParsed.data,
    pinned,
    viewId: view.id,
    viewVersion: view.version,

    status: () => {
      if (status === 'mounted' && clock.now() >= expiresAt) {
        status = 'expired';
      }
      return status;
    },

    sequence: () => sequence,
    state: () => state,
    tree: () => currentTree,

    mount(correlationId: string): SessionMountResult | SessionErrorResult {
      const cid = parseCorrelation(correlationId);
      if (!cid.ok) return cid.error;
      const active = ensureActive(cid.value);
      if (active) return active;
      if (status === 'mounted') {
        return err(cid.value, 'CONFLICT', 'Session already mounted');
      }

      try {
        state = startState();
        let effects: ViewEffect[] = [];
        if (view.mountAction !== undefined) {
          const def = view.actions.get(view.mountAction);
          if (def === undefined) {
            return err(cid.value, 'INTERNAL', `mountAction "${view.mountAction}" missing`);
          }
          const payloadParsed = def.payload.safeParse(undefined);
          if (!payloadParsed.success) {
            return err(
              cid.value,
              'VALIDATION_FAILED',
              `mountAction "${view.mountAction}" payload must accept undefined`,
              { issues: payloadParsed.error.issues.map((i) => i.message) },
            );
          }
          const result = def.handler(state, payloadParsed.data);
          state = result.state;
          effects = [...(result.effects ?? [])];
        }
        sequence = 0;
        currentTree = renderTree(state);
        status = 'mounted';
        replays.clear();
        return {
          type: 'render',
          correlationId: cid.value,
          tree: currentTree,
          stateVersion: sequence,
          effects,
        };
      } catch (e) {
        return errFromUnknown(cid.value, e);
      }
    },

    dispatch(input: DispatchActionInput): SessionDispatchResult {
      const parsedEvent = hostActionEventSchema.safeParse({
        type: 'action',
        correlationId: input.correlationId,
        actionId: input.actionId,
        ...(input.args !== undefined ? { args: input.args } : {}),
        ...(input.formState !== undefined ? { formState: input.formState } : {}),
        stateVersion: input.stateVersion,
      });
      if (!parsedEvent.success) {
        return err(
          typeof input.correlationId === 'string' ? input.correlationId : 'cor_invalid',
          'VALIDATION_FAILED',
          'Malformed action message',
          { issues: parsedEvent.error.issues.map((i) => i.message) },
        );
      }

      const event = parsedEvent.data;
      const active = ensureActive(event.correlationId);
      if (active) return active;
      if (status !== 'mounted' || currentTree === undefined) {
        return err(event.correlationId, 'INVALID_REQUEST', 'Session is not mounted');
      }

      // Dedup / replay by correlation id (action invocation identity)
      const prior = replays.get(event.correlationId);
      if (prior !== undefined) {
        return { ...prior.result, replayed: true };
      }

      const versionCheck = stateVersionSchema.safeParse(event.stateVersion);
      if (!versionCheck.success) {
        return err(event.correlationId, 'VALIDATION_FAILED', 'Invalid stateVersion');
      }

      if (event.stateVersion < sequence) {
        return {
          type: 'resync',
          correlationId: event.correlationId,
          tree: currentTree,
          stateVersion: sequence,
          reason: 'stale',
        };
      }
      if (event.stateVersion > sequence) {
        return err(event.correlationId, 'CONFLICT', 'stateVersion ahead of server', {
          server: sequence,
          client: event.stateVersion,
        });
      }

      const actionIdParsed = actionIdSchema.safeParse(event.actionId);
      if (!actionIdParsed.success) {
        return err(event.correlationId, 'VALIDATION_FAILED', 'Invalid actionId');
      }
      const actionId: ActionId = actionIdParsed.data;
      const def = view.actions.get(actionId);
      if (def === undefined) {
        return err(event.correlationId, 'NOT_FOUND', `Unknown action "${actionId}"`);
      }

      if (event.args !== undefined) {
        if (event.args !== null && typeof event.args === 'object' && !Array.isArray(event.args)) {
          try {
            assertNoPollution(event.args as Record<string, unknown>, 'args');
          } catch {
            return err(event.correlationId, 'VALIDATION_FAILED', 'Prototype-pollution key in args');
          }
        }
      }
      if (event.formState !== undefined) {
        try {
          assertNoPollution(event.formState, 'formState');
          if (Object.keys(event.formState).length > MAX_FORM_FIELDS) {
            return err(event.correlationId, 'VALIDATION_FAILED', 'Too many form fields');
          }
        } catch {
          return err(
            event.correlationId,
            'VALIDATION_FAILED',
            'Prototype-pollution key in formState',
          );
        }
      }

      const payloadRaw =
        event.args !== undefined
          ? event.args
          : event.formState !== undefined
            ? event.formState
            : undefined;
      const payloadParsed = def.payload.safeParse(payloadRaw);
      if (!payloadParsed.success) {
        return err(event.correlationId, 'VALIDATION_FAILED', 'Action payload validation failed', {
          issues: payloadParsed.error.issues.map((i) => i.message),
        });
      }

      try {
        // Merge formState into state bindings before handler when provided
        let nextState = state;
        if (event.formState !== undefined) {
          nextState = { ...state };
          for (const [name, value] of Object.entries(event.formState)) {
            if (POLLUTION_KEYS.has(name)) {
              return err(event.correlationId, 'VALIDATION_FAILED', 'Forbidden form field name');
            }
            nextState = writeBoundValue(
              nextState as Record<string, unknown>,
              { name, path: name },
              value,
            ) as S;
          }
        }

        const result = def.handler(nextState, payloadParsed.data);
        const effects = result.effects ?? [];
        const newTree = renderTree(result.state);
        const patch = diffTreesVerified(currentTree, newTree);

        sequence += 1;
        state = result.state;
        currentTree = newTree;

        const patchResult: SessionPatchResult = {
          type: 'patch',
          correlationId: event.correlationId,
          patch,
          stateVersion: sequence,
          effects,
          replayed: false,
        };
        replays.set(event.correlationId, { result: patchResult });
        return patchResult;
      } catch (e) {
        return errFromUnknown(event.correlationId, e, sequence);
      }
    },

    inputChange(input: InputChangeInput): SessionDispatchResult {
      const parsed = hostInputChangeEventSchema.safeParse({
        type: 'inputChange',
        correlationId: input.correlationId,
        nodeId: input.nodeId,
        name: input.name,
        value: input.value,
        stateVersion: input.stateVersion,
      });
      if (!parsed.success) {
        return err(
          typeof input.correlationId === 'string' ? input.correlationId : 'cor_invalid',
          'VALIDATION_FAILED',
          'Malformed inputChange message',
        );
      }
      const event = parsed.data;
      const active = ensureActive(event.correlationId);
      if (active) return active;
      if (status !== 'mounted' || currentTree === undefined) {
        return err(event.correlationId, 'INVALID_REQUEST', 'Session is not mounted');
      }

      const prior = replays.get(event.correlationId);
      if (prior !== undefined) {
        return { ...prior.result, replayed: true };
      }

      if (event.stateVersion < sequence) {
        return {
          type: 'resync',
          correlationId: event.correlationId,
          tree: currentTree,
          stateVersion: sequence,
          reason: 'stale',
        };
      }
      if (event.stateVersion > sequence) {
        return err(event.correlationId, 'CONFLICT', 'stateVersion ahead of server');
      }

      if (POLLUTION_KEYS.has(event.name)) {
        return err(event.correlationId, 'VALIDATION_FAILED', 'Forbidden field name');
      }
      const valueCheck = boundedJsonValueSchema.safeParse(event.value);
      if (!valueCheck.success) {
        return err(event.correlationId, 'VALIDATION_FAILED', 'Invalid input value');
      }

      try {
        const nextState = writeBoundValue(
          state as Record<string, unknown>,
          { name: event.name, path: event.name },
          valueCheck.data,
        ) as S;
        const newTree = renderTree(nextState);
        const patch = diffTreesVerified(currentTree, newTree);
        sequence += 1;
        state = nextState;
        currentTree = newTree;
        const patchResult: SessionPatchResult = {
          type: 'patch',
          correlationId: event.correlationId,
          patch,
          stateVersion: sequence,
          effects: [],
          replayed: false,
        };
        replays.set(event.correlationId, { result: patchResult });
        return patchResult;
      } catch (e) {
        return errFromUnknown(event.correlationId, e, sequence);
      }
    },

    unmount(correlationId: string): void {
      const cid = CorrelationId.safeParse(correlationId);
      if (!cid.success) return;
      if (status === 'pending') {
        status = 'unmounted';
        return;
      }
      status = 'unmounted';
      currentTree = undefined;
      replays.clear();
    },
  };
}

function parseCorrelation(
  correlationId: string,
): { ok: true; value: string } | { ok: false; error: SessionErrorResult } {
  const parsed = CorrelationId.safeParse(correlationId);
  if (!parsed.success) {
    return {
      ok: false,
      error: err(
        typeof correlationId === 'string' && correlationId.length > 0
          ? correlationId.slice(0, 128)
          : 'cor_invalid',
        'VALIDATION_FAILED',
        'Invalid correlationId',
      ),
    };
  }
  return { ok: true, value: parsed.data };
}

function err(
  correlationId: string,
  code: ConstructorParameters<typeof PlatformError>[0],
  message: string,
  details?: Record<string, unknown>,
  stateVersion?: number,
): SessionErrorResult {
  return {
    type: 'error',
    correlationId,
    error: new PlatformError(code, message, { details: details ?? {} }),
    ...(stateVersion !== undefined ? { stateVersion } : {}),
  };
}

function errFromUnknown(
  correlationId: string,
  e: unknown,
  stateVersion?: number,
): SessionErrorResult {
  if (e instanceof PlatformError) {
    return {
      type: 'error',
      correlationId,
      error: e,
      ...(stateVersion !== undefined ? { stateVersion } : {}),
    };
  }
  const message = e instanceof Error ? e.message : 'Internal session error';
  return err(correlationId, 'INTERNAL', message, undefined, stateVersion);
}

function structuredCloneSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
