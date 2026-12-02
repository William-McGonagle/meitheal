/**
 * Supervises one child process per installation+version.
 *
 * TRUSTED-DEVELOPMENT execution — not a security sandbox:
 * - Node `--permission` is applied when available (FS read allowlist of artifact dir + host;
 *   child_process / worker_threads / addons denied by omission of --allow-*).
 * - Network is NOT blocked by `--permission` on Node 24.
 * - Crashed children never take down the runner; in-flight calls fail normalized.
 */

import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlatformError, type JsonValue, type WireError, toWireError } from '@meitheal/contracts';
import { verifyArtifact } from '@meitheal/compiler';
import { loadArtifactPath } from '@meitheal/adapter-sqlite';
import type { Digest } from '@meitheal/contracts';
import {
  CIRCUIT_COOLDOWN_MS,
  CIRCUIT_FAILURE_THRESHOLD,
  IDLE_SHUTDOWN_MS,
  MAX_IPC_MESSAGE_BYTES,
  RESPAWN_BACKOFF_MS,
  UI_ACTION_DEADLINE_MS,
  tryParseIpcPayload,
  type HostToSupervisorMessage,
  type IpcHttpRequest,
  type SupervisorToHostMessage,
  type UiIpcHostEvent,
} from './exec-ipc.js';

export interface ChildSlotKey {
  readonly installationId: string;
  readonly appVersion: string;
  readonly artifactDigest: Digest;
}

function slotId(key: ChildSlotKey): string {
  return `${key.installationId}@${key.appVersion}:${key.artifactDigest}`;
}

export interface SupervisedInvokeRequest {
  readonly key: ChildSlotKey;
  readonly artifactsRoot: string;
  readonly functionId: string;
  readonly input: JsonValue;
  readonly correlationId: string;
  readonly invocationId: string;
  readonly deadlineMs: number;
  readonly auth: {
    readonly userId: string | null;
    readonly roles: readonly string[];
    readonly serviceId?: string | null;
  };
  /** When set, the child runs the matching `httpRoutes` handler (`http_invoke`) instead of a function. */
  readonly http?: IpcHttpRequest;
  readonly signal?: AbortSignal;
  readonly onCtxCall: (call: {
    readonly id: string;
    readonly invocationId: string;
    readonly correlationId: string | undefined;
    readonly method: string;
    readonly args: readonly JsonValue[];
  }) => Promise<JsonValue>;
  readonly onLog: (entry: {
    readonly invocationId: string;
    readonly correlationId: string | undefined;
    readonly level: 'info' | 'warn' | 'error';
    readonly message: string;
    readonly fields?: { readonly [key: string]: JsonValue };
  }) => void;
}

export interface SupervisedUiMountRequest {
  readonly key: ChildSlotKey;
  readonly artifactsRoot: string;
  readonly sessionId: string;
  readonly viewId: string;
  readonly correlationId: string;
  readonly pin: { readonly artifactDigest: Digest; readonly releaseId: string };
  readonly auth: { readonly userId: string | null; readonly roles: readonly string[] };
  readonly route?: string;
  readonly params?: JsonValue;
  readonly ttlMs?: number;
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

export interface SupervisedUiActionRequest {
  readonly key: ChildSlotKey;
  readonly artifactsRoot: string;
  readonly sessionId: string;
  readonly correlationId: string;
  readonly event: UiIpcHostEvent;
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

export interface SupervisedUiUnmountRequest {
  readonly key: ChildSlotKey;
  readonly artifactsRoot: string;
  readonly sessionId: string;
  readonly correlationId: string;
  readonly deadlineMs?: number;
}

export interface ExecSupervisor {
  invoke(request: SupervisedInvokeRequest): Promise<JsonValue>;
  /** Drive a view session inside the supervised child (Phase 10). */
  uiMount(request: SupervisedUiMountRequest): Promise<JsonValue>;
  uiAction(request: SupervisedUiActionRequest): Promise<JsonValue>;
  uiUnmount(request: SupervisedUiUnmountRequest): Promise<void>;
  /** Prevent idle shutdown while UI sessions pin this child slot. */
  retainForUi(key: ChildSlotKey): void;
  releaseForUi(key: ChildSlotKey): void;
  /** Optional: notified when a child slot process exits (UI sessions should end). */
  setOnChildExit(handler: ((key: ChildSlotKey) => void) | undefined): void;
  shutdown(): Promise<void>;
  /** Test/introspection: active child pids. */
  childPids(): number[];
}

interface PendingInvoke {
  readonly resolve: (value: JsonValue) => void;
  readonly reject: (err: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly callId: string;
  readonly onCtx: SupervisedInvokeRequest['onCtxCall'];
  readonly onLog: SupervisedInvokeRequest['onLog'];
  readonly correlationId: string;
  readonly invocationId: string;
}

interface ChildSlot {
  readonly key: ChildSlotKey;
  readonly artifactsRoot: string;
  child: ChildProcess | undefined;
  ready: boolean;
  starting: Promise<void> | undefined;
  failures: number;
  circuitOpenUntil: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  pending: Map<string, PendingInvoke>;
  /** Active remote-UI sessions that require this child to stay warm. */
  uiRetainCount: number;
  backendPath: string;
  hostPath: string;
}

function resolveHostPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'exec-host.mjs'),
    join(here, '..', '..', 'src', 'exec', 'exec-host.mjs'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new PlatformError('INTERNAL', 'exec-host.mjs not found next to supervisor');
}

function cleanChildEnv(): NodeJS.ProcessEnv {
  return {
    LANG: 'C',
    TZ: 'UTC',
    NODE_ENV: 'production',
  };
}

function permissionArgs(artifactDir: string, hostPath: string): string[] {
  // Documented limitation: --permission does NOT block network on Node 24.
  // Omitting --allow-child-process / --allow-worker / --allow-addons denies those APIs.
  // Use realpath: on macOS tmpdir is often /var → /private/var; the permission model
  // matches real paths, so allowing the unresolved path silently fails FS reads.
  const artReal = realpathSync(artifactDir);
  const hostReal = realpathSync(hostPath);
  const art = artReal.endsWith('/') ? artReal : `${artReal}/`;
  const hostDir = dirname(hostReal);
  const hostDirSlash = hostDir.endsWith('/') ? hostDir : `${hostDir}/`;
  const execReal = realpathSync(process.execPath);
  const execDir = dirname(execReal);
  const execDirSlash = execDir.endsWith('/') ? execDir : `${execDir}/`;
  return [
    '--permission',
    `--allow-fs-read=${art}`,
    `--allow-fs-read=${hostReal}`,
    `--allow-fs-read=${hostDirSlash}`,
    `--allow-fs-read=${execReal}`,
    `--allow-fs-read=${execDirSlash}`,
  ];
}

export function createExecSupervisor(): ExecSupervisor {
  const slots = new Map<string, ChildSlot>();
  let shuttingDown = false;
  let callSeq = 0;
  let onChildExit: ((key: ChildSlotKey) => void) | undefined;

  const touchIdle = (slot: ChildSlot): void => {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
      if (slot.pending.size > 0) return;
      if (slot.uiRetainCount > 0) return;
      void killChild(slot, 'idle');
    }, IDLE_SHUTDOWN_MS);
    slot.idleTimer.unref?.();
  };

  const ensureSlot = (key: ChildSlotKey, artifactsRoot: string): ChildSlot => {
    const id = slotId(key);
    let slot = slots.get(id);
    if (!slot) {
      slot = {
        key,
        artifactsRoot,
        child: undefined,
        ready: false,
        starting: undefined,
        failures: 0,
        circuitOpenUntil: 0,
        idleTimer: undefined,
        pending: new Map(),
        uiRetainCount: 0,
        backendPath: '',
        hostPath: '',
      };
      slots.set(id, slot);
    }
    return slot;
  };

  const failPending = (slot: ChildSlot, err: PlatformError): void => {
    for (const [, p] of slot.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    slot.pending.clear();
  };

  const killChild = async (slot: ChildSlot, reason: string): Promise<void> => {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    const child = slot.child;
    slot.child = undefined;
    slot.ready = false;
    slot.starting = undefined;
    if (!child || child.killed) return;
    try {
      child.send({ v: 1, type: 'shutdown' } satisfies SupervisorToHostMessage);
    } catch {
      /* ignore */
    }
    const force = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, 1_000);
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      try {
        child.kill('SIGTERM');
      } catch {
        resolve();
      }
    });
    clearTimeout(force);
    void reason;
  };

  const handleMessage = (slot: ChildSlot, raw: unknown): void => {
    let msg: HostToSupervisorMessage;
    try {
      msg = tryParseIpcPayload(raw) as HostToSupervisorMessage;
    } catch {
      return;
    }
    if (msg.type === 'ready') {
      slot.ready = true;
      return;
    }
    if (msg.type === 'fatal') {
      failPending(
        slot,
        new PlatformError('INTERNAL', 'Function host failed', {
          details: { reason: msg.detail ?? 'fatal' },
        }),
      );
      void killChild(slot, 'fatal');
      return;
    }
    if (msg.type === 'log') {
      // Fan out to any pending with matching invocation, else first
      for (const p of slot.pending.values()) {
        if (msg.invocationId && p.invocationId !== msg.invocationId) continue;
        p.onLog({
          invocationId: msg.invocationId ?? p.invocationId,
          correlationId: msg.correlationId ?? p.correlationId,
          level: msg.level ?? 'info',
          message: msg.message ?? '',
          ...(msg.fields !== undefined ? { fields: msg.fields } : {}),
        });
        break;
      }
      return;
    }
    if (msg.type === 'ctx_call' && typeof msg.id === 'string') {
      const pending = [...slot.pending.values()].find(
        (p) => !msg.invocationId || p.invocationId === msg.invocationId,
      );
      if (!pending || typeof msg.method !== 'string') {
        try {
          slot.child?.send({
            v: 1,
            type: 'ctx_result',
            id: msg.id,
            ok: false,
            error: toWireError(
              new PlatformError('INTERNAL', 'No in-flight invocation for ctx call'),
            ),
          } satisfies SupervisorToHostMessage);
        } catch {
          /* ignore */
        }
        return;
      }
      void (async () => {
        try {
          const value = await pending.onCtx({
            id: msg.id!,
            invocationId: msg.invocationId ?? pending.invocationId,
            correlationId: msg.correlationId ?? pending.correlationId,
            method: msg.method!,
            args: msg.args ?? [],
          });
          const size = Buffer.byteLength(JSON.stringify(value), 'utf8');
          if (size > MAX_IPC_MESSAGE_BYTES) {
            throw new PlatformError('RESOURCE_EXHAUSTED', 'ctx result too large');
          }
          slot.child?.send({
            v: 1,
            type: 'ctx_result',
            id: msg.id!,
            ok: true,
            value,
          } satisfies SupervisorToHostMessage);
        } catch (err) {
          try {
            slot.child?.send({
              v: 1,
              type: 'ctx_result',
              id: msg.id!,
              ok: false,
              error: toWireError(err, pending.correlationId),
            } satisfies SupervisorToHostMessage);
          } catch {
            /* ignore */
          }
        }
      })();
      return;
    }
    if ((msg.type === 'invoke_result' || msg.type === 'ui_result') && typeof msg.id === 'string') {
      const pending = slot.pending.get(msg.id);
      if (!pending) return; // late reply after timeout/cancel — ignore
      slot.pending.delete(msg.id);
      clearTimeout(pending.timer);
      touchIdle(slot);
      if (msg.ok) {
        const value = msg.type === 'ui_result' ? (msg.result ?? null) : (msg.output ?? null);
        pending.resolve(value);
      } else {
        const wire = msg.error as WireError | undefined;
        pending.reject(
          wire
            ? PlatformError.fromWire(wire)
            : new PlatformError('INTERNAL', 'Function failed', {
                correlationId: pending.correlationId,
              }),
        );
      }
    }
  };

  const ensureChild = async (slot: ChildSlot): Promise<void> => {
    if (slot.ready && slot.child && !slot.child.killed) return;
    if (slot.starting) {
      await slot.starting;
      return;
    }
    const now = Date.now();
    if (slot.circuitOpenUntil > now) {
      throw new PlatformError('RESOURCE_EXHAUSTED', 'Function worker circuit open', {
        retryable: true,
        details: { openUntil: slot.circuitOpenUntil },
      });
    }

    slot.starting = (async () => {
      const artifactDir = loadArtifactPath(slot.artifactsRoot, slot.key.artifactDigest);
      if (!artifactDir) {
        throw new PlatformError('NOT_FOUND', 'Artifact not found in store');
      }
      const verified = await verifyArtifact(artifactDir);
      if (!verified.ok) {
        throw new PlatformError('INTERNAL', 'Artifact failed verification before spawn', {
          details: { errors: verified.errors.slice(0, 5) },
        });
      }
      const backendPath = realpathSync(join(artifactDir, 'backend.js'));
      if (!existsSync(backendPath)) {
        throw new PlatformError('INTERNAL', 'Artifact missing backend.js');
      }
      slot.backendPath = backendPath;
      slot.hostPath = realpathSync(resolveHostPath());
      const artReal = realpathSync(artifactDir);

      const backoff =
        RESPAWN_BACKOFF_MS[Math.min(slot.failures, RESPAWN_BACKOFF_MS.length - 1)] ?? 100;
      if (slot.failures > 0) {
        await new Promise((r) => setTimeout(r, backoff));
      }

      const child = fork(slot.hostPath, [backendPath], {
        execPath: process.execPath,
        execArgv: permissionArgs(artReal, slot.hostPath),
        env: cleanChildEnv(),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        serialization: 'json',
      });
      slot.child = child;
      slot.ready = false;

      child.on('message', (raw) => handleMessage(slot, raw));
      child.on('exit', () => {
        slot.child = undefined;
        slot.ready = false;
        slot.failures += 1;
        if (slot.failures >= CIRCUIT_FAILURE_THRESHOLD) {
          slot.circuitOpenUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
        }
        failPending(
          slot,
          new PlatformError('INTERNAL', 'Function worker exited', {
            details: { reason: 'child_exit' },
          }),
        );
        try {
          onChildExit?.(slot.key);
        } catch {
          /* ignore listener errors */
        }
      });
      child.on('error', () => {
        failPending(slot, new PlatformError('INTERNAL', 'Function worker error'));
      });

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new PlatformError('INTERNAL', 'Function worker ready timeout'));
        }, 10_000);
        const onMsg = (raw: unknown) => {
          try {
            const msg = tryParseIpcPayload(raw) as HostToSupervisorMessage;
            if (msg.type === 'ready') {
              clearTimeout(timer);
              child.off('message', onMsg);
              slot.ready = true;
              slot.failures = 0;
              resolve();
            }
            if (msg.type === 'fatal') {
              clearTimeout(timer);
              child.off('message', onMsg);
              reject(
                new PlatformError('INTERNAL', 'Function worker failed to start', {
                  details: { reason: msg.detail },
                }),
              );
            }
          } catch {
            /* ignore */
          }
        };
        child.on('message', onMsg);
        child.once('exit', () => {
          clearTimeout(timer);
          reject(new PlatformError('INTERNAL', 'Function worker exited during start'));
        });
      });
    })();

    try {
      await slot.starting;
    } finally {
      slot.starting = undefined;
    }
  };

  const sendUiCall = async (
    request: {
      readonly key: ChildSlotKey;
      readonly artifactsRoot: string;
      readonly correlationId: string;
      readonly deadlineMs?: number;
      readonly signal?: AbortSignal;
    },
    message: SupervisorToHostMessage,
  ): Promise<JsonValue> => {
    if (shuttingDown) {
      throw new PlatformError('CANCELLED', 'Runner is shutting down');
    }
    const slot = ensureSlot(request.key, request.artifactsRoot);
    await ensureChild(slot);
    const callId = message.id ?? `ui_${++callSeq}_${Date.now()}`;
    const deadlineMs = request.deadlineMs ?? UI_ACTION_DEADLINE_MS;
    const result = await new Promise<JsonValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        slot.pending.delete(callId);
        try {
          slot.child?.send({
            v: 1,
            type: 'cancel',
            id: callId,
          } satisfies SupervisorToHostMessage);
        } catch {
          /* ignore */
        }
        reject(
          new PlatformError('DEADLINE_EXCEEDED', 'UI session call deadline exceeded', {
            correlationId: request.correlationId,
            retryable: false,
          }),
        );
      }, deadlineMs);

      slot.pending.set(callId, {
        resolve,
        reject,
        timer,
        callId,
        onCtx: async () => {
          throw new PlatformError('INTERNAL', 'UI session handlers cannot call ctx');
        },
        onLog: () => undefined,
        correlationId: request.correlationId,
        invocationId: callId,
      });

      const onAbort = (): void => {
        slot.pending.delete(callId);
        clearTimeout(timer);
        try {
          slot.child?.send({
            v: 1,
            type: 'cancel',
            id: callId,
          } satisfies SupervisorToHostMessage);
        } catch {
          /* ignore */
        }
        reject(
          new PlatformError('CANCELLED', 'UI session call cancelled', {
            correlationId: request.correlationId,
          }),
        );
      };
      if (request.signal?.aborted) {
        onAbort();
        return;
      }
      request.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        slot.child!.send({ ...message, id: callId } satisfies SupervisorToHostMessage);
      } catch (err) {
        slot.pending.delete(callId);
        clearTimeout(timer);
        reject(err);
      }
    });
    touchIdle(slot);
    return result;
  };

  return {
    async invoke(request) {
      if (shuttingDown) {
        throw new PlatformError('CANCELLED', 'Runner is shutting down');
      }
      const slot = ensureSlot(request.key, request.artifactsRoot);

      await ensureChild(slot);
      const callId = `call_${++callSeq}_${Date.now()}`;
      const result = await new Promise<JsonValue>((resolve, reject) => {
        const timer = setTimeout(() => {
          slot.pending.delete(callId);
          try {
            slot.child?.send({
              v: 1,
              type: 'cancel',
              id: callId,
            } satisfies SupervisorToHostMessage);
          } catch {
            /* ignore */
          }
          // Kill and respawn on deadline — in-flight fails, not auto-retried here.
          void killChild(slot, 'deadline').then(() => {
            reject(
              new PlatformError('DEADLINE_EXCEEDED', 'Function deadline exceeded', {
                correlationId: request.correlationId,
                retryable: false,
              }),
            );
          });
        }, request.deadlineMs);

        slot.pending.set(callId, {
          resolve,
          reject,
          timer,
          callId,
          onCtx: request.onCtxCall,
          onLog: request.onLog,
          correlationId: request.correlationId,
          invocationId: request.invocationId,
        });

        const onAbort = (): void => {
          slot.pending.delete(callId);
          clearTimeout(timer);
          try {
            slot.child?.send({
              v: 1,
              type: 'cancel',
              id: callId,
            } satisfies SupervisorToHostMessage);
          } catch {
            /* ignore */
          }
          reject(
            new PlatformError('CANCELLED', 'Function call cancelled', {
              correlationId: request.correlationId,
            }),
          );
        };
        if (request.signal?.aborted) {
          onAbort();
          return;
        }
        request.signal?.addEventListener('abort', onAbort, { once: true });

        try {
          slot.child!.send({
            v: 1,
            type: request.http !== undefined ? 'http_invoke' : 'invoke',
            id: callId,
            correlationId: request.correlationId,
            invocationId: request.invocationId,
            functionId: request.functionId,
            input: request.input,
            deadlineMs: request.deadlineMs,
            auth: request.auth,
            ...(request.http !== undefined ? { http: request.http } : {}),
          } satisfies SupervisorToHostMessage);
        } catch (err) {
          slot.pending.delete(callId);
          clearTimeout(timer);
          reject(err);
        }
      });
      touchIdle(slot);
      return result;
    },

    async uiMount(request) {
      return sendUiCall(request, {
        v: 1,
        type: 'ui_mount',
        correlationId: request.correlationId,
        sessionId: request.sessionId,
        viewId: request.viewId,
        pin: request.pin,
        auth: request.auth,
        ...(request.route !== undefined ? { route: request.route } : {}),
        ...(request.params !== undefined ? { params: request.params } : {}),
        ...(request.ttlMs !== undefined ? { ttlMs: request.ttlMs } : {}),
      });
    },

    async uiAction(request) {
      return sendUiCall(request, {
        v: 1,
        type: 'ui_action',
        correlationId: request.correlationId,
        sessionId: request.sessionId,
        event: request.event,
      });
    },

    async uiUnmount(request) {
      await sendUiCall(request, {
        v: 1,
        type: 'ui_unmount',
        correlationId: request.correlationId,
        sessionId: request.sessionId,
      });
    },

    retainForUi(key) {
      const id = slotId(key);
      const slot = slots.get(id);
      if (slot) {
        slot.uiRetainCount += 1;
        touchIdle(slot);
      }
    },

    releaseForUi(key) {
      const id = slotId(key);
      const slot = slots.get(id);
      if (!slot) return;
      slot.uiRetainCount = Math.max(0, slot.uiRetainCount - 1);
      touchIdle(slot);
    },

    setOnChildExit(handler) {
      onChildExit = handler;
    },

    async shutdown() {
      shuttingDown = true;
      const all = [...slots.values()];
      slots.clear();
      await Promise.all(all.map((s) => killChild(s, 'shutdown')));
    },

    childPids() {
      const pids: number[] = [];
      for (const s of slots.values()) {
        if (s.child?.pid) pids.push(s.child.pid);
      }
      return pids;
    },
  };
}
