/**
 * Remote UI orchestration (Phase 10 runner half).
 *
 * Session state machines run inside the supervised child via ui_* IPC.
 * The runner owns identity, release pinning, expiry, bounds, effect execution,
 * and protocol validation of every outgoing tree/patch.
 */

import type { DatabaseSync } from 'node:sqlite';
import {
  PlatformError,
  callerScopeSchema,
  isJsonValue,
  newId,
  type Digest,
  type EnvironmentId,
  type JsonValue,
  type WorkspaceId,
} from '@meitheal/contracts';
import type { AppRegistry } from '@meitheal/adapter-sqlite';
import type { AppManifest, ManifestViewDeclare } from '@meitheal/manifest';
import {
  UI_PROTOCOL_VERSION,
  applyPatch,
  hostActionEventSchema,
  hostInputChangeEventSchema,
  isInternalRoute,
  type UiNode,
  type UiPatch,
} from '@meitheal/ui-protocol';
import { z } from 'zod';
import type { ExecSupervisor } from '../exec/exec-supervisor.js';
import type { FunctionInvoker } from '../functions/functions-invoke.js';
import type { PolicyService } from '../auth/policy-service.js';
import {
  createUiSessionRegistry,
  type UiSessionRecord,
  type UiSessionRegistry,
} from './ui-session-registry.js';
import {
  assertValidOutgoingPatch,
  assertValidOutgoingTree,
  patchAsJson,
  sanitizeNavigate,
  sanitizeToast,
  treeAsJson,
} from './ui-validate.js';
import { DEFAULT_UI_SESSION_TTL_MS } from '../exec/exec-ipc.js';

export interface UiViewListItem {
  readonly appId: string;
  readonly viewId: string;
  readonly title: string;
  readonly navLabel?: string;
  /** Full-bleed browser path when declared (file routes / manifest). */
  readonly route?: string;
  /** Interface this view implements (for composed surfaces). */
  readonly implementsInterface?: string;
  /** ADR-0012 dual mode. Default protocol when omitted. */
  readonly uiMode?: 'protocol' | 'react-guest';
  /** App version pin (needed to load guest assets). */
  readonly version?: string;
  /** Absolute guest iframe URL when uiMode is react-guest. */
  readonly guestUrl?: string;
}

export interface UiMountResult {
  readonly sessionId: string;
  readonly protocolVersion: string;
  readonly sequence: number;
  readonly tree: JsonValue;
}

export interface UiActionResult {
  readonly sequence: number;
  readonly patches?: JsonValue;
  readonly snapshot?: JsonValue;
  readonly toast?: { readonly message: string; readonly tone?: string };
  readonly navigate?: string;
}

export interface UiService {
  listViews(actor: { userId: string; roles: readonly string[] }): readonly UiViewListItem[];
  mount(
    actor: { userId: string; roles: readonly string[] },
    input: {
      readonly appId: string;
      readonly viewId: string;
      readonly route?: string;
      readonly params?: JsonValue;
    },
  ): Promise<UiMountResult>;
  action(
    actor: { userId: string; roles: readonly string[] },
    input: {
      readonly sessionId: string;
      readonly correlationId: string;
      readonly sequence: number;
      readonly event: unknown;
    },
  ): Promise<UiActionResult>;
  unmount(actor: { userId: string; roles: readonly string[] }, sessionId: string): Promise<void>;
  /** Test/CLI helper. */
  readonly sessions: UiSessionRegistry;
}

export interface UiServiceOptions {
  readonly db: DatabaseSync;
  readonly registry: AppRegistry;
  readonly supervisor: ExecSupervisor;
  readonly invoker: FunctionInvoker;
  readonly policy: PolicyService;
  readonly artifactsRoot: string;
  readonly workspaceId: WorkspaceId;
  readonly environmentId: EnvironmentId;
  readonly resolveInstallationId: (appId: string, version: string) => string | undefined;
  /** Guest asset origin (ADR-0012). When unset, react-guest views omit guestUrl. */
  readonly guestOrigin?: () => string | undefined;
  /** Shell origin used as postMessage target / query param for guests. */
  readonly shellOrigin?: () => string | undefined;
}

interface ChildSessionResult {
  readonly type: string;
  readonly correlationId?: string;
  readonly tree?: unknown;
  readonly patch?: unknown;
  readonly stateVersion?: number;
  readonly effects?: unknown;
  readonly replayed?: boolean;
  readonly reason?: string;
  readonly error?: { readonly code?: string; readonly message?: string };
}

const invokeEffectSchema = z
  .object({
    kind: z.literal('invoke'),
    contractId: z.string().min(1).max(256),
    input: z.unknown(),
    onResult: z.string().min(1).max(128),
  })
  .strict();

const navigateEffectSchema = z
  .object({
    kind: z.literal('navigate'),
    to: z.string().min(1).max(2048),
  })
  .strict();

const toastEffectSchema = z
  .object({
    kind: z.literal('toast'),
    message: z.string().min(1).max(512),
    tone: z.string().optional(),
  })
  .strict();

function parseChildResult(raw: JsonValue): ChildSessionResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PlatformError('INTERNAL', 'Child returned a non-object UI result', {
      details: { severity: 'close_session' },
    });
  }
  return raw as unknown as ChildSessionResult;
}

function viewsFromManifest(manifest: AppManifest): readonly ManifestViewDeclare[] {
  return manifest.views ?? [];
}

export function createUiService(options: UiServiceOptions): UiService {
  const sessions = createUiSessionRegistry();
  const { registry, supervisor, invoker, policy, artifactsRoot } = options;

  supervisor.setOnChildExit((key) => {
    for (const s of sessions.listByChildKey(key)) {
      const closed = sessions.markClosed(s.sessionId);
      if (closed) {
        try {
          registry.unpinInvocation(closed.releaseId);
        } catch {
          /* pin may already be gone */
        }
        supervisor.releaseForUi(closed.childKey);
      }
    }
  });

  const resolveActiveApp = (appId: string) => {
    const release = registry.getActiveRelease();
    if (!release) {
      throw new PlatformError('NOT_FOUND', 'No active release');
    }
    const pin = release.apps.find((a) => a.appId === appId && a.status === 'active');
    if (!pin) {
      throw new PlatformError('NOT_FOUND', `App not active: ${appId}`);
    }
    const published = registry.getVersion(appId, pin.version);
    if (!published) {
      throw new PlatformError('NOT_FOUND', `App version missing: ${appId}@${pin.version}`);
    }
    const installationId = options.resolveInstallationId(appId, pin.version);
    if (!installationId) {
      throw new PlatformError('NOT_FOUND', `Installation missing for ${appId}@${pin.version}`);
    }
    return {
      release,
      pin,
      manifest: published.manifest,
      installationId,
      artifactDigest: pin.artifactDigest as Digest,
    };
  };

  const closeSession = async (session: UiSessionRecord, notifyChild: boolean): Promise<void> => {
    const closed = sessions.markClosed(session.sessionId);
    if (!closed) return;
    if (notifyChild) {
      try {
        await supervisor.uiUnmount({
          key: closed.childKey,
          artifactsRoot,
          sessionId: closed.sessionId,
          correlationId: newId('cor'),
          deadlineMs: 5_000,
        });
      } catch {
        /* child may already be dead */
      }
    }
    try {
      registry.unpinInvocation(closed.releaseId);
    } catch {
      /* ignore */
    }
    supervisor.releaseForUi(closed.childKey);
  };

  const applyEffects = async (
    session: UiSessionRecord,
    actor: { userId: string; roles: readonly string[] },
    effectsRaw: unknown,
    sequence: number,
  ): Promise<{
    sequence: number;
    patches: UiPatch[];
    toast?: { message: string; tone?: string };
    navigate?: string;
    snapshot?: UiNode;
  }> => {
    const patches: UiPatch[] = [];
    let currentSeq = sequence;
    let toast: { message: string; tone?: string } | undefined;
    let navigate: string | undefined;
    let snapshot: UiNode | undefined;

    if (!Array.isArray(effectsRaw)) {
      return { sequence: currentSeq, patches };
    }

    for (const effect of effectsRaw) {
      const invoke = invokeEffectSchema.safeParse(effect);
      if (invoke.success) {
        if (!isJsonValue(invoke.data.input)) {
          throw new PlatformError('INTERNAL', 'Invoke effect input is not JSON');
        }
        const scope = callerScopeSchema.parse({
          workspaceId: options.workspaceId,
          environmentId: options.environmentId,
          actor: { kind: 'user', id: actor.userId },
          installationId: session.installationId,
          releaseId: session.releaseId,
          depth: 0,
        });
        const output = await invoker.invokeFunction({
          caller: scope,
          contractId: invoke.data.contractId,
          input: invoke.data.input,
          correlationId: newId('cor'),
        });
        const followCorrelation = newId('cor');
        const followRaw = await supervisor.uiAction({
          key: session.childKey,
          artifactsRoot,
          sessionId: session.sessionId,
          correlationId: followCorrelation,
          event: {
            type: 'action',
            correlationId: followCorrelation,
            actionId: invoke.data.onResult,
            args: output,
            stateVersion: currentSeq,
          },
        });
        const follow = parseChildResult(followRaw);
        const applied = await absorbChildResult(session, follow, { closeOnInvalid: true });
        currentSeq = applied.sequence;
        if (applied.patches) patches.push(applied.patches);
        if (applied.snapshot) snapshot = applied.snapshot;
        if (applied.toast) toast = applied.toast;
        if (applied.navigate) navigate = applied.navigate;
        // Nested effects from onResult (rare) — one level only to bound recursion
        if (Array.isArray(follow.effects) && follow.effects.length > 0) {
          const nested = await applyEffects(session, actor, follow.effects, currentSeq);
          currentSeq = nested.sequence;
          patches.push(...nested.patches);
          if (nested.toast) toast = nested.toast;
          if (nested.navigate) navigate = nested.navigate;
          if (nested.snapshot) snapshot = nested.snapshot;
        }
        continue;
      }

      const nav = navigateEffectSchema.safeParse(effect);
      if (nav.success) {
        if (isInternalRoute(nav.data.to)) {
          navigate = nav.data.to;
        }
        continue;
      }

      const toastParsed = toastEffectSchema.safeParse(effect);
      if (toastParsed.success) {
        const clean = sanitizeToast(toastParsed.data);
        if (clean) toast = clean;
      }
    }

    return {
      sequence: currentSeq,
      patches,
      ...(toast !== undefined ? { toast } : {}),
      ...(navigate !== undefined ? { navigate } : {}),
      ...(snapshot !== undefined ? { snapshot } : {}),
    };
  };

  const absorbChildResult = async (
    session: UiSessionRecord,
    result: ChildSessionResult,
    opts: { closeOnInvalid: boolean },
  ): Promise<{
    sequence: number;
    patches?: UiPatch;
    snapshot?: UiNode;
    toast?: { message: string; tone?: string };
    navigate?: string;
    error?: PlatformError;
  }> => {
    if (result.type === 'error') {
      const code = result.error?.code;
      const message = result.error?.message ?? 'UI session error';
      if (code === 'DEADLINE_EXCEEDED') {
        await closeSession(session, false);
        throw new PlatformError('DEADLINE_EXCEEDED', 'UI session expired');
      }
      return {
        sequence: session.sequence,
        error: new PlatformError(
          typeof code === 'string' && code.length > 0 ? (code as never) : 'INTERNAL',
          message,
        ),
      };
    }

    if (result.type === 'resync' || result.type === 'render') {
      try {
        const { tree } = assertValidOutgoingTree(result.tree, result.correlationId);
        const seq =
          typeof result.stateVersion === 'number' && Number.isInteger(result.stateVersion)
            ? result.stateVersion
            : session.sequence;
        session.sequence = seq;
        return { sequence: seq, snapshot: tree };
      } catch (err) {
        if (opts.closeOnInvalid) await closeSession(session, true);
        throw err;
      }
    }

    if (result.type === 'patch') {
      try {
        const { patch } = assertValidOutgoingPatch(result.patch, result.correlationId);
        const seq =
          typeof result.stateVersion === 'number' && Number.isInteger(result.stateVersion)
            ? result.stateVersion
            : session.sequence;
        session.sequence = seq;
        return { sequence: seq, patches: patch };
      } catch (err) {
        if (opts.closeOnInvalid) await closeSession(session, true);
        throw err;
      }
    }

    if (opts.closeOnInvalid) await closeSession(session, true);
    throw new PlatformError('INTERNAL', `Unexpected UI child result type: ${result.type}`, {
      details: { severity: 'close_session' },
    });
  };

  return {
    sessions,

    listViews(actor) {
      sessions.sweepExpired();
      const release = registry.getActiveRelease();
      if (!release) return [];
      const out: UiViewListItem[] = [];
      for (const pin of release.apps) {
        if (pin.status !== 'active') continue;
        const published = registry.getVersion(pin.appId, pin.version);
        if (!published) continue;
        for (const view of viewsFromManifest(published.manifest)) {
          const decision = policy.decide(actor, `interface/${view.id}`, 'read');
          if (!decision.allow) continue;
          const uiMode = view.uiMode ?? 'protocol';
          const guestOrigin = options.guestOrigin?.();
          const shellOrigin = options.shellOrigin?.();
          let guestUrl: string | undefined;
          if (uiMode === 'react-guest' && guestOrigin && shellOrigin) {
            const q = new URLSearchParams({ shellOrigin });
            guestUrl = `${guestOrigin.replace(/\/$/, '')}/apps/${pin.appId}/${pin.version}/index.html?${q.toString()}`;
          }
          out.push({
            appId: pin.appId,
            viewId: view.id,
            title: view.title,
            version: pin.version,
            uiMode,
            ...(view.navLabel !== undefined ? { navLabel: view.navLabel } : {}),
            ...(view.route !== undefined ? { route: view.route } : {}),
            ...(view.implements !== undefined
              ? { implementsInterface: view.implements.interface }
              : {}),
            ...(guestUrl !== undefined ? { guestUrl } : {}),
          });
        }
      }
      return out.sort((a, b) =>
        a.appId === b.appId
          ? a.viewId < b.viewId
            ? -1
            : a.viewId > b.viewId
              ? 1
              : 0
          : a.appId < b.appId
            ? -1
            : 1,
      );
    },

    async mount(actor, input) {
      sessions.sweepExpired();
      policy.require(actor, `interface/${input.viewId}`, 'read');
      if (input.route !== undefined && !isInternalRoute(input.route)) {
        throw new PlatformError('VALIDATION_FAILED', 'route must be an internal path');
      }

      const resolved = resolveActiveApp(input.appId);
      const declared = viewsFromManifest(resolved.manifest).find((v) => v.id === input.viewId);
      if (!declared) {
        throw new PlatformError('NOT_FOUND', `View not declared: ${input.viewId}`);
      }
      if (declared.uiMode === 'react-guest') {
        throw new PlatformError(
          'VALIDATION_FAILED',
          `View "${input.viewId}" is react-guest; mount via guest iframe bridge`,
        );
      }

      const session = sessions.create({
        userId: actor.userId,
        appId: input.appId,
        viewId: input.viewId,
        installationId: resolved.installationId,
        releaseId: resolved.release.releaseId,
        artifactDigest: resolved.artifactDigest,
        appVersion: resolved.pin.version,
        ttlMs: DEFAULT_UI_SESSION_TTL_MS,
      });

      registry.pinInvocation(session.releaseId);
      supervisor.retainForUi(session.childKey);

      try {
        const correlationId = newId('cor');
        const raw = await supervisor.uiMount({
          key: session.childKey,
          artifactsRoot,
          sessionId: session.sessionId,
          viewId: input.viewId,
          correlationId,
          pin: {
            artifactDigest: session.artifactDigest,
            releaseId: session.releaseId,
          },
          auth: { userId: actor.userId, roles: actor.roles },
          ...(input.route !== undefined ? { route: input.route } : {}),
          ...(input.params !== undefined ? { params: input.params } : {}),
          ttlMs: DEFAULT_UI_SESSION_TTL_MS,
        });
        const result = parseChildResult(raw);
        const absorbed = await absorbChildResult(session, result, { closeOnInvalid: true });
        if (absorbed.error || !absorbed.snapshot) {
          await closeSession(session, true);
          throw absorbed.error ?? new PlatformError('INTERNAL', 'UI mount failed');
        }
        let tree = absorbed.snapshot;
        let sequence = absorbed.sequence;
        // mountAction may return invoke effects — apply before the client sees the tree
        // so list pages can auto-load without a manual "Load" click.
        if (Array.isArray(result.effects) && result.effects.length > 0) {
          const effectsApplied = await applyEffects(session, actor, result.effects, sequence);
          sequence = effectsApplied.sequence;
          if (effectsApplied.snapshot !== undefined) {
            tree = effectsApplied.snapshot;
          } else {
            for (const patch of effectsApplied.patches) {
              const next = applyPatch(tree, patch);
              if (!next.ok || next.tree === undefined) {
                await closeSession(session, true);
                throw new PlatformError('INTERNAL', 'UI mount effects produced an invalid patch', {
                  details: { diagnostics: next.diagnostics.slice(0, 10) },
                });
              }
              tree = next.tree;
            }
          }
        }
        return {
          sessionId: session.sessionId,
          protocolVersion: UI_PROTOCOL_VERSION,
          sequence,
          tree: treeAsJson(tree),
        };
      } catch (err) {
        await closeSession(session, false);
        throw err;
      }
    },

    async action(actor, input) {
      sessions.sweepExpired();
      const session = sessions.requireForUser(input.sessionId, actor.userId);

      const prior = session.replays.get(input.correlationId);
      if (prior !== undefined) {
        return prior as UiActionResult;
      }

      return sessions.runSerialized(session, async () => {
        // Re-check after waiting on the queue
        if (session.closed || Date.now() >= session.expiresAt) {
          session.closed = true;
          throw new PlatformError('DEADLINE_EXCEEDED', 'UI session expired');
        }
        const cached = session.replays.get(input.correlationId);
        if (cached !== undefined) return cached as UiActionResult;

        type NormalizedEvent =
          | {
              readonly type: 'action';
              readonly correlationId: string;
              readonly actionId: string;
              readonly args?: JsonValue;
              readonly formState?: { readonly [key: string]: JsonValue };
              readonly stateVersion: number;
            }
          | {
              readonly type: 'inputChange';
              readonly correlationId: string;
              readonly nodeId: string;
              readonly name: string;
              readonly value: JsonValue;
              readonly stateVersion: number;
            };

        let event: NormalizedEvent;

        if (
          input.event !== null &&
          typeof input.event === 'object' &&
          !Array.isArray(input.event) &&
          (input.event as { type?: unknown }).type === 'action'
        ) {
          const parsed = hostActionEventSchema.safeParse({
            ...(input.event as object),
            correlationId: input.correlationId,
            stateVersion: input.sequence,
          });
          if (!parsed.success) {
            throw new PlatformError('VALIDATION_FAILED', 'Malformed action event', {
              details: { issues: parsed.error.issues.map((i) => i.message) },
            });
          }
          const d = parsed.data;
          event = {
            type: 'action',
            correlationId: d.correlationId,
            actionId: d.actionId,
            stateVersion: d.stateVersion,
            ...(d.args !== undefined ? { args: d.args } : {}),
            ...(d.formState !== undefined ? { formState: d.formState } : {}),
          };
        } else if (
          input.event !== null &&
          typeof input.event === 'object' &&
          !Array.isArray(input.event) &&
          (input.event as { type?: unknown }).type === 'inputChange'
        ) {
          const parsed = hostInputChangeEventSchema.safeParse({
            ...(input.event as object),
            correlationId: input.correlationId,
            stateVersion: input.sequence,
          });
          if (!parsed.success) {
            throw new PlatformError('VALIDATION_FAILED', 'Malformed inputChange event', {
              details: { issues: parsed.error.issues.map((i) => i.message) },
            });
          }
          const d = parsed.data;
          event = {
            type: 'inputChange',
            correlationId: d.correlationId,
            nodeId: d.nodeId,
            name: d.name,
            value: d.value,
            stateVersion: d.stateVersion,
          };
        } else {
          throw new PlatformError(
            'VALIDATION_FAILED',
            'event must be action or inputChange (formSubmit uses action+formState)',
          );
        }

        let raw: JsonValue;
        try {
          raw = await supervisor.uiAction({
            key: session.childKey,
            artifactsRoot,
            sessionId: session.sessionId,
            correlationId: input.correlationId,
            event: event,
          });
        } catch (err) {
          if (
            err instanceof PlatformError &&
            err.details &&
            (err.details as { reason?: string }).reason === 'child_exit'
          ) {
            await closeSession(session, false);
            throw new PlatformError('INTERNAL', 'UI worker crashed during action', {
              details: { reason: 'child_exit' },
            });
          }
          throw err;
        }

        const child = parseChildResult(raw);
        if (child.type === 'error' && child.error?.code === 'DEADLINE_EXCEEDED') {
          await closeSession(session, false);
          throw new PlatformError('DEADLINE_EXCEEDED', 'UI session expired');
        }

        const absorbed = await absorbChildResult(session, child, { closeOnInvalid: true });
        if (absorbed.error) {
          throw absorbed.error;
        }

        let response: UiActionResult;
        if (absorbed.snapshot) {
          response = {
            sequence: absorbed.sequence,
            snapshot: treeAsJson(absorbed.snapshot),
          };
        } else if (absorbed.patches) {
          const effectsApplied = await applyEffects(
            session,
            actor,
            child.effects,
            absorbed.sequence,
          );
          const mergedOps = [
            ...absorbed.patches.ops,
            ...effectsApplied.patches.flatMap((p) => p.ops),
          ];
          const mergedPatch: UiPatch = mergedOps.length > 0 ? { ops: mergedOps } : absorbed.patches;
          // Re-validate merged patch when non-empty
          if (mergedOps.length > 0) {
            assertValidOutgoingPatch(mergedPatch, input.correlationId);
          }
          response = {
            sequence: effectsApplied.sequence,
            patches: patchAsJson(mergedPatch),
            ...(effectsApplied.toast !== undefined ? { toast: effectsApplied.toast } : {}),
            ...(effectsApplied.navigate !== undefined ? { navigate: effectsApplied.navigate } : {}),
            ...(effectsApplied.snapshot !== undefined
              ? { snapshot: treeAsJson(effectsApplied.snapshot) }
              : {}),
          };
          // If effects produced a snapshot resync, prefer snapshot over patches
          if (effectsApplied.snapshot) {
            response = {
              sequence: effectsApplied.sequence,
              snapshot: treeAsJson(effectsApplied.snapshot),
              ...(effectsApplied.toast !== undefined ? { toast: effectsApplied.toast } : {}),
              ...(effectsApplied.navigate !== undefined
                ? { navigate: effectsApplied.navigate }
                : {}),
            };
          }
        } else {
          throw new PlatformError('INTERNAL', 'UI action produced no patches or snapshot');
        }

        const nav = sanitizeNavigate(response.navigate);
        const toast = response.toast ? sanitizeToast(response.toast) : undefined;
        const finalResponse: UiActionResult = {
          sequence: response.sequence,
          ...(response.patches !== undefined ? { patches: response.patches } : {}),
          ...(response.snapshot !== undefined ? { snapshot: response.snapshot } : {}),
          ...(toast !== undefined ? { toast } : {}),
          ...(nav !== undefined ? { navigate: nav } : {}),
        };

        session.replays.set(input.correlationId, finalResponse);
        session.sequence = finalResponse.sequence;
        return finalResponse;
      });
    },

    async unmount(actor, sessionId) {
      sessions.sweepExpired();
      // Only the mounting user can unmount; unknown / other-user ids are a quiet no-op
      // (no existence leak). Own already-closed sessions are also idempotent.
      const owned = sessions.getForUser(sessionId, actor.userId);
      if (!owned) return;
      await closeSession(owned, true);
    },
  };
}
