/**
 * Portable function handler context surface (Phase 09 + Phase 13).
 * Implementations live on the trusted runtime; this module is types-only / thin stubs
 * for authoring. Unsupported capabilities must fail with CAPABILITY_UNAVAILABLE.
 */

import type { JsonValue } from '@meitheal/contracts';

export interface FunctionAuthSummary {
  readonly userId: string | null;
  readonly roles: readonly string[];
  /** Throws UNAUTHENTICATED when no user actor is present. */
  requireUser(): { readonly userId: string; readonly roles: readonly string[] };
}

export interface FunctionUserProjection {
  readonly id: string;
  readonly displayName: string;
  readonly roles: readonly string[];
  readonly disabled: boolean;
}

export interface FunctionUsers {
  /** Limited directory projection — never returns secrets or session tokens. */
  get(userId: string): Promise<FunctionUserProjection | null>;
  list(opts?: { readonly limit?: number; readonly cursor?: string }): Promise<{
    readonly users: readonly FunctionUserProjection[];
    readonly nextCursor?: string;
  }>;
}

export interface FunctionPermissions {
  /** Effective permission strings for the current actor (server-derived). */
  list(): Promise<readonly string[]>;
  has(permission: string): Promise<boolean>;
}

export interface FunctionDbTable {
  findById(id: unknown, opts?: Record<string, unknown>): Promise<unknown>;
  findMany(opts?: Record<string, unknown>): Promise<unknown>;
  create(data: unknown): Promise<unknown>;
  update(id: unknown, patch: unknown, opts?: Record<string, unknown>): Promise<unknown>;
  delete(id: unknown, opts?: Record<string, unknown>): Promise<unknown>;
  count(opts?: Record<string, unknown>): Promise<unknown>;
}

export interface FunctionDbHandle {
  execute(query: unknown): Promise<unknown>;
  table(tableId: string): FunctionDbTable;
}

export interface FunctionApps {
  call(
    contractId: string,
    input: JsonValue,
    opts?: { readonly version?: string; readonly idempotencyKey?: string },
  ): Promise<JsonValue>;
}

export interface FunctionConfig {
  get(key: string): Promise<JsonValue | null>;
  getSecret(key: string): Promise<JsonValue | null>;
}

export interface FunctionLog {
  info(message: string, fields?: Record<string, JsonValue>): void;
  warn(message: string, fields?: Record<string, JsonValue>): void;
  error(message: string, fields?: Record<string, JsonValue>): void;
}

export interface FunctionEventsEmitOptions {
  readonly partitionKey?: string;
  readonly correlationId?: string;
  readonly causationId?: string;
  readonly version?: string;
}

/**
 * Control-plane event emit (not atomic with business DB writes).
 * Prefer `create`/`update`/`delete` options `{ outbox: { eventType, payload } }` on the
 * name-based `ctx.db` client (`createDbClient`) so the event commits with the mutation.
 */
export interface FunctionEvents {
  emit(
    eventType: string,
    payload: JsonValue,
    opts?: FunctionEventsEmitOptions,
  ): Promise<{ readonly eventId: string }>;
}

export interface FunctionJobsEnqueueOptions {
  readonly runAt?: string;
  readonly delayMs?: number;
  readonly dedupeKey?: string;
  readonly maxAttempts?: number;
}

export interface FunctionJobs {
  enqueue(
    handlerFunctionId: string,
    payload: JsonValue,
    opts?: FunctionJobsEnqueueOptions,
  ): Promise<{ readonly jobId: string }>;
}

export interface FunctionWorkflowsStartOptions {
  readonly version?: string;
  readonly dedupeKey?: string;
}

export interface FunctionWorkflows {
  start(
    workflowId: string,
    input?: JsonValue,
    opts?: FunctionWorkflowsStartOptions,
  ): Promise<{ readonly runId: string }>;
}

export interface FunctionStoragePutOptions {
  readonly contentType?: string;
  readonly fileName?: string;
}

export interface FunctionStorageObject {
  readonly fileId: string;
  readonly digest: string;
  readonly size: number;
  readonly contentType: string;
  readonly fileName: string;
}

export interface FunctionStorageDownloadRef {
  readonly ref: string;
  readonly expiresAt: string;
}

export interface FunctionStorage {
  put(data: Uint8Array | string, opts?: FunctionStoragePutOptions): Promise<FunctionStorageObject>;
  /** Metadata only — never returns a filesystem path. */
  stat(fileId: string): Promise<FunctionStorageObject | null>;
  /** Scoped expiring download reference (not a raw path). */
  createDownloadRef(
    fileId: string,
    opts?: { readonly ttlSeconds?: number },
  ): Promise<FunctionStorageDownloadRef>;
  /** Read bytes through an unexpired scoped ref owned by this installation. */
  readByRef(
    ref: string,
  ): Promise<{ readonly bytesBase64: string; readonly object: FunctionStorageObject }>;
  delete(fileId: string): Promise<void>;
}

export interface FunctionCache {
  get(key: string): Promise<JsonValue | null>;
  set(key: string, value: JsonValue, opts?: { readonly ttlSeconds?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface FunctionNotifications {
  enqueue(input: {
    readonly userId: string;
    readonly title: string;
    readonly body?: string;
  }): Promise<{ readonly notificationId: string }>;
}

export interface FunctionRealtime {
  /**
   * Publish an authorized realtime event for the current installation.
   * Local runner delivers via SSE when the UI protocol supports it; otherwise CAPABILITY_UNAVAILABLE.
   */
  publish(channel: string, payload: JsonValue): Promise<void>;
}

export interface FunctionEmailSendResult {
  readonly simulated: true;
  readonly messageId: string;
  readonly fixtureId: string;
}

export interface FunctionEmail {
  send(input: {
    readonly to: string;
    readonly subject: string;
    readonly body: string;
  }): Promise<FunctionEmailSendResult>;
}

export interface FunctionAiGenerateResult {
  readonly simulated: true;
  readonly text: string;
  readonly fixtureId: string;
}

export interface FunctionAi {
  generate(input: { readonly prompt: string }): Promise<FunctionAiGenerateResult>;
}

export interface FunctionHttpResponse {
  readonly simulated: true;
  readonly status: number;
  readonly body: JsonValue;
  readonly fixtureId: string;
}

export interface FunctionHttp {
  /**
   * Default-deny outbound. Only fixture-backed requests succeed and are labelled simulated.
   */
  request(input: {
    readonly method: string;
    readonly url: string;
    readonly headers?: Record<string, string>;
    readonly body?: JsonValue;
  }): Promise<FunctionHttpResponse>;
}

export interface FunctionConnections {
  /** Fixture-only connection lookup; never opens real external connections. */
  get(connectionId: string): Promise<{
    readonly simulated: true;
    readonly connectionId: string;
    readonly fixtureId: string;
    readonly status: 'ready' | 'missing';
  }>;
}

/**
 * Context passed to portable backend handlers. Exact types for generated table clients
 * are produced by typegen; this is the structural runtime contract.
 */
export interface FunctionCtx {
  readonly auth: FunctionAuthSummary;
  readonly users: FunctionUsers;
  readonly permissions: FunctionPermissions;
  readonly config: FunctionConfig;
  readonly log: FunctionLog;
  readonly apps: FunctionApps;
  readonly events: FunctionEvents;
  readonly jobs: FunctionJobs;
  readonly workflows: FunctionWorkflows;
  readonly storage: FunctionStorage;
  readonly cache: FunctionCache;
  readonly notifications: FunctionNotifications;
  readonly realtime: FunctionRealtime;
  readonly email: FunctionEmail;
  readonly ai: FunctionAi;
  readonly http: FunctionHttp;
  readonly connections: FunctionConnections;
  db(databaseAlias: string, schemaContractOrAlias: string): FunctionDbHandle;
}

export type FunctionHandler<I = unknown, O = unknown> = (
  ctx: FunctionCtx,
  input: I,
) => Promise<O> | O;
