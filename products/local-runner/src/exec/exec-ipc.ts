/**
 * Length-bounded JSON IPC between the runner supervisor and app child hosts.
 *
 * Framing (when using stdio frames): uint32 BE length + UTF-8 JSON.
 * With `child_process.fork` IPC we still enforce the same size bound before parse/send.
 *
 * TRUSTED-DEVELOPMENT ONLY: identity, installation, release and actor always live on the
 * supervisor side. Child payloads may carry opaque invocation ids and capability args only —
 * never authoritative principals.
 */

import { PlatformError, type JsonValue, type WireError } from '@meitheal/contracts';

export const MAX_IPC_MESSAGE_BYTES = 1_048_576;
export const MAX_IPC_OUTPUT_BYTES = 512 * 1024;
export const DEFAULT_FUNCTION_DEADLINE_MS = 30_000;
export const MAX_FUNCTION_DEADLINE_MS = 15 * 60 * 1000;
export const MAX_NESTED_DEPTH = 8;
export const IDLE_SHUTDOWN_MS = 60_000;
export const CIRCUIT_FAILURE_THRESHOLD = 5;
export const CIRCUIT_COOLDOWN_MS = 15_000;
export const RESPAWN_BACKOFF_MS = [100, 250, 500, 1000, 2000] as const;

export type ExecEffect = 'read' | 'write' | 'external';

/** Bounded host→app UI event for child IPC (action | inputChange). */
export type UiIpcHostEvent =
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

/**
 * Trusted-side HTTP request projection passed to `httpRoutes` handlers (ADR-0013).
 * Built by the runner after authentication; headers are an allow-listed subset (never credentials).
 */
export interface IpcHttpRequest {
  /** `"METHOD /template/:param"` key into the backend's `httpRoutes` (already matched by the runner). */
  readonly routeKey: string;
  readonly method: string;
  readonly path: string;
  readonly params: { readonly [key: string]: string };
  readonly query: { readonly [key: string]: string | readonly string[] };
  readonly headers: { readonly [key: string]: string };
  readonly body: JsonValue;
}

/** Normalized handler result returned over IPC (`invoke_result.output`). */
export interface IpcHttpResponse {
  readonly status: number;
  readonly headers: { readonly [key: string]: string };
  /** Absent when the handler returned no body. */
  readonly body?: JsonValue;
}

export interface SupervisorToHostMessage {
  readonly v: 1;
  readonly type:
    | 'invoke'
    | 'http_invoke'
    | 'ctx_result'
    | 'cancel'
    | 'shutdown'
    | 'ping'
    | 'ui_mount'
    | 'ui_action'
    | 'ui_unmount';
  readonly id?: string;
  readonly correlationId?: string;
  readonly invocationId?: string;
  readonly functionId?: string;
  readonly input?: JsonValue;
  readonly deadlineMs?: number;
  readonly auth?: {
    readonly userId: string | null;
    readonly roles: readonly string[];
    /** Service principal id for API-key callers (trusted-side derived). */
    readonly serviceId?: string | null;
  };
  /** `http_invoke` request projection. */
  readonly http?: IpcHttpRequest;
  readonly ok?: boolean;
  readonly value?: JsonValue;
  readonly error?: WireError;
  /** UI session id (runner-owned). */
  readonly sessionId?: string;
  readonly viewId?: string;
  readonly route?: string;
  readonly params?: JsonValue;
  readonly ttlMs?: number;
  readonly pin?: {
    readonly artifactDigest: string;
    readonly releaseId: string;
  };
  readonly event?: UiIpcHostEvent;
}

export interface HostToSupervisorMessage {
  readonly v: 1;
  readonly type: 'ready' | 'invoke_result' | 'ctx_call' | 'log' | 'pong' | 'fatal' | 'ui_result';
  readonly id?: string;
  readonly correlationId?: string;
  readonly invocationId?: string;
  readonly ok?: boolean;
  readonly output?: JsonValue;
  readonly error?: WireError;
  readonly method?: string;
  readonly args?: readonly JsonValue[];
  readonly level?: 'info' | 'warn' | 'error';
  readonly message?: string;
  readonly fields?: { readonly [key: string]: JsonValue };
  readonly detail?: string;
  /** UI child result payload (bounded JSON). */
  readonly result?: JsonValue;
}

export const DEFAULT_UI_SESSION_TTL_MS = 30 * 60 * 1000;
export const MAX_UI_SESSIONS_PER_USER_APP = 8;
export const UI_ACTION_DEADLINE_MS = 30_000;

export function encodeIpcMessage(message: unknown): Buffer {
  let json: string;
  try {
    json = JSON.stringify(message);
  } catch {
    throw new PlatformError('INTERNAL', 'IPC message is not JSON-serializable');
  }
  const body = Buffer.from(json, 'utf8');
  if (body.byteLength > MAX_IPC_MESSAGE_BYTES) {
    throw new PlatformError('RESOURCE_EXHAUSTED', 'IPC message exceeds size limit', {
      details: { limit: MAX_IPC_MESSAGE_BYTES, size: body.byteLength },
    });
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(body.byteLength, 0);
  return Buffer.concat([header, body]);
}

export function tryParseIpcPayload(
  raw: unknown,
): HostToSupervisorMessage | SupervisorToHostMessage {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PlatformError('INVALID_REQUEST', 'IPC payload must be an object');
  }
  const size = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  if (size > MAX_IPC_MESSAGE_BYTES) {
    throw new PlatformError('RESOURCE_EXHAUSTED', 'IPC payload exceeds size limit', {
      details: { limit: MAX_IPC_MESSAGE_BYTES, size },
    });
  }
  const msg = raw as { v?: unknown; type?: unknown };
  if (msg.v !== 1 || typeof msg.type !== 'string') {
    throw new PlatformError('INVALID_REQUEST', 'IPC payload missing v/type');
  }
  return raw as HostToSupervisorMessage | SupervisorToHostMessage;
}

export function assertOutputBounded(output: JsonValue): void {
  const size = Buffer.byteLength(JSON.stringify(output), 'utf8');
  if (size > MAX_IPC_OUTPUT_BYTES) {
    throw new PlatformError('RESOURCE_EXHAUSTED', 'Function output exceeds size limit', {
      details: { limit: MAX_IPC_OUTPUT_BYTES, size },
    });
  }
}
