/**
 * Function invocation entry points: nested app-to-app calls, CLI/admin, DispatcherPort, HTTP.
 * Identity always comes from the trusted dispatch context (never child payloads).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  MAX_INVOCATION_DEPTH,
  PlatformError,
  capabilityUnavailable,
  isJsonValue,
  newId,
  type Actor,
  type CallerScope,
  type InvocationEnvelope,
  type JsonValue,
} from '@meitheal/contracts';
import type { DispatcherPort } from '@meitheal/core';
import type { AppRegistry, BusinessDatabaseManager } from '@meitheal/adapter-sqlite';
import type { Digest } from '@meitheal/contracts';
import {
  DEFAULT_CACHE_TTL_SECONDS,
  MAX_CACHE_TTL_SECONDS,
  cacheDelete,
  cacheGet,
  cacheSet,
  getUser,
  insertNotification,
  listUsers,
} from '@meitheal/adapter-sqlite';
import { canonicalCapabilityId } from '@meitheal/manifest';
import type { FunctionsRegistry, RegisteredFunction } from './functions-registry.js';
import { hasInvocationGrant, pinHasFunctionDependency } from './functions-registry.js';
import type { ExecSupervisor } from '../exec/exec-supervisor.js';
import type { ExecDataBridge } from '../exec/exec-data.js';
import { assertValidInput, assertValidOutput } from '../exec/exec-validate.js';
import type { IdempotencyScope, IdempotencyStore } from '../exec/exec-idempotency.js';
import {
  DEFAULT_FUNCTION_DEADLINE_MS,
  MAX_FUNCTION_DEADLINE_MS,
  MAX_NESTED_DEPTH,
  assertOutputBounded,
  type IpcHttpRequest,
  type IpcHttpResponse,
} from '../exec/exec-ipc.js';
import type { Logger } from '../runtime/logger.js';
import { redact } from '../runtime/logger.js';
import type { PolicyService } from '../auth/policy-service.js';
import type { StorageService } from '../capabilities/storage-service.js';
import type { ServiceFixtures } from '../capabilities/service-fixtures.js';
import type { RealtimeHub } from '../capabilities/realtime-hub.js';

function actorScope(actor: Actor): Pick<IdempotencyScope, 'actorKind' | 'actorId'> {
  if (actor.kind === 'system') return { actorKind: 'system', actorId: '' };
  return { actorKind: actor.kind, actorId: actor.id };
}

export interface InvokeFunctionInput {
  readonly caller: CallerScope;
  readonly contractId: string;
  readonly version?: string;
  readonly input: JsonValue;
  readonly idempotencyKey?: string;
  /**
   * Trusted system delivery (events/jobs): allow durable idempotency keys even when the
   * function is not derived-idempotent, so at-least-once retries stay logically once.
   */
  readonly systemDeliveryIdempotency?: boolean;
  /**
   * Trusted (set by the events service only): the event whose delivery is running this handler.
   * Events emitted via `ctx.events.emit` during the call get this as `causationId` regardless of
   * what the handler passes, so the causation chain (and its depth bound) cannot be dodged.
   */
  readonly causationEventId?: string;
  readonly deadlineMs?: number;
  readonly correlationId?: string;
  readonly signal?: AbortSignal;
  /**
   * Trusted (set only by runner boundary code for `authMode: 'none'` entry points): the call is anonymous and
   * evaluated with installation grants only. Nested `apps.call` is denied for anonymous callers.
   */
  readonly anonymous?: boolean;
  /** Remaining parent deadline (ms absolute timestamp). */
  readonly parentDeadlineAt?: number;
  /** Cycle guard stack of contract ids already on the call chain. */
  readonly callStack?: readonly string[];
}

/** Trusted-side resolution of an `api/**\/route.ts` entry on the ACTIVE release (ADR-0013). */
export interface ResolvedHttpRoute {
  readonly routeId: string;
  readonly routeVersion: string;
  /** `"METHOD /template/:param"` key into the backend `httpRoutes` map. */
  readonly routeKey: string;
  readonly appId: string;
  readonly appVersion: string;
  readonly installationId: string;
  readonly artifactDigest: Digest;
  readonly releaseId: string;
  /** App-level capability requirements (gate `ctx.*` for route handlers). */
  readonly requires: readonly { readonly id: string; readonly minProtocol?: string }[];
}

export interface InvokeHttpRouteInput {
  /** Trusted caller: `service` actor (API key / session-less) or `system` for anonymous routes. */
  readonly caller: CallerScope;
  readonly anonymous?: boolean;
  readonly route: ResolvedHttpRoute;
  readonly request: Omit<IpcHttpRequest, 'routeKey'>;
  readonly correlationId?: string;
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

export interface FunctionInvoker {
  invokeFunction(input: InvokeFunctionInput): Promise<JsonValue>;
  /** Run a file-discovered HTTP route handler in the supervised child (ADR-0013). */
  invokeHttpRoute(input: InvokeHttpRouteInput): Promise<IpcHttpResponse>;
  asDispatcher(): DispatcherPort;
  recentLogs(limit?: number): readonly FunctionLogEntry[];
}

export interface FunctionLogEntry {
  readonly at: string;
  readonly level: 'info' | 'warn' | 'error';
  readonly message: string;
  readonly correlationId?: string;
  readonly invocationId?: string;
  readonly contractId?: string;
  readonly fields?: Record<string, unknown>;
}

export interface FunctionInvokerEventsPort {
  emit(input: {
    readonly eventType: string;
    readonly payload: unknown;
    readonly version?: string;
    readonly partitionKey?: string;
    readonly correlationId?: string;
    readonly causationId?: string;
    readonly producerInstallationId?: string;
    readonly producerAppId?: string;
    readonly declaredEventTypes: readonly string[];
  }): { readonly eventId: string };
  enqueueJob(input: {
    readonly installationId: string;
    readonly appId: string;
    readonly handlerFunctionId: string;
    readonly payload: unknown;
    readonly runAt?: string;
    readonly delayMs?: number;
    readonly dedupeKey?: string;
    readonly maxAttempts?: number;
  }): { readonly jobId: string };
}

export interface FunctionInvokerOptions {
  readonly db: DatabaseSync;
  readonly registry: AppRegistry;
  readonly functions: FunctionsRegistry;
  readonly supervisor: ExecSupervisor;
  readonly data: ExecDataBridge;
  readonly idempotency: IdempotencyStore;
  readonly policy: PolicyService;
  readonly artifactsRoot: string;
  readonly workspaceRoot: string;
  readonly logger: Logger;
  readonly manager: BusinessDatabaseManager;
  /** Set after construction when the events service is ready (circular with invoker). */
  eventsRef?: { current: FunctionInvokerEventsPort | undefined };
  /** Set after construction when the workflows service is ready. */
  workflowsRef?: {
    current:
      | {
          start(input: {
            workflowId: string;
            version: string;
            installationId: string;
            appId: string;
            input?: JsonValue;
            actorUserId?: string;
            dedupeKey?: string;
            triggerKind?: 'ctx';
          }): Promise<{ runId: string; status: string }>;
        }
      | undefined;
  };
  storage?: StorageService;
  fixtures?: ServiceFixtures;
  realtime?: RealtimeHub;
}

/** Trusted-side auth projection handed to the child and to ctx dispatch. */
interface InvokeAuth {
  userId: string | null;
  roles: string[];
  serviceId: string | null;
  /** Anonymous (`authMode: 'none'`): installation grants only. */
  installationOnly: boolean;
}

function actorSummary(actor: Actor): { userId: string | null; serviceId: string | null } {
  if (actor.kind === 'user') return { userId: actor.id, serviceId: null };
  if (actor.kind === 'service') return { userId: null, serviceId: actor.id };
  return { userId: null, serviceId: null };
}

function loadRoles(db: DatabaseSync, userId: string | null): string[] {
  if (!userId) return [];
  const user = getUser(db, userId);
  return user?.roles ?? [];
}

const BASELINE_CAPABILITIES = new Set(['auth', 'log', 'users', 'permissions']);

const DECLARED_CAPABILITIES = new Set([
  'db',
  'apps',
  'config',
  'events',
  'storage',
  'files',
  'cache',
  'notifications',
  'realtime',
  'email',
  'ai',
  'http',
  'http-outbound',
  'connections',
]);

function fnDeclaresCapability(fn: RegisteredFunction, capability: string): boolean {
  const want = canonicalCapabilityId(capability);
  return fn.requires.some((r) => canonicalCapabilityId(r.id) === want || r.id === capability);
}

function requireCapability(fn: RegisteredFunction, capability: string): void {
  if (BASELINE_CAPABILITIES.has(capability)) return;
  if (
    !DECLARED_CAPABILITIES.has(capability) &&
    !DECLARED_CAPABILITIES.has(canonicalCapabilityId(capability))
  ) {
    throw capabilityUnavailable(capability, 'unknown ctx capability');
  }
  if (!fnDeclaresCapability(fn, capability)) {
    throw capabilityUnavailable(capability, 'not declared in function requires');
  }
}

function readConfigValue(
  workspaceRoot: string,
  appId: string,
  key: string,
  secret: boolean,
): JsonValue | null {
  const safeApp = appId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeKey = key.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (secret) {
    const secretFile = join(workspaceRoot, '.platform', 'secrets', safeApp, `${safeKey}.secret`);
    if (existsSync(secretFile)) {
      try {
        return readFileSync(secretFile, 'utf8');
      } catch {
        return null;
      }
    }
    // Legacy test/layout: JSON-encoded secret files.
    const jsonFile = join(workspaceRoot, '.platform', 'secrets', safeApp, `${safeKey}.json`);
    if (!existsSync(jsonFile)) return null;
    try {
      const raw = JSON.parse(readFileSync(jsonFile, 'utf8')) as unknown;
      return isJsonValue(raw) ? raw : null;
    } catch {
      return null;
    }
  }
  const file = join(workspaceRoot, '.platform', 'config', safeApp, `${safeKey}.json`);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return isJsonValue(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function createFunctionInvoker(options: FunctionInvokerOptions): FunctionInvoker {
  const logs: FunctionLogEntry[] = [];
  const maxLogs = 500;
  options.idempotency.maintain();

  const pushLog = (entry: FunctionLogEntry): void => {
    logs.push(entry);
    if (logs.length > maxLogs) logs.splice(0, logs.length - maxLogs);
    options.logger.log(entry.level, 'function.log', {
      correlationId: entry.correlationId,
      invocationId: entry.invocationId,
      contractId: entry.contractId,
      message: entry.message,
      ...(entry.fields ? { fields: redact(entry.fields) as Record<string, unknown> } : {}),
    });
  };

  const logSinkFor =
    (contractId: string, appId: string) =>
    (entry: {
      readonly invocationId: string;
      readonly correlationId: string | undefined;
      readonly level: 'info' | 'warn' | 'error';
      readonly message: string;
      readonly fields?: { readonly [key: string]: JsonValue };
    }): void => {
      const secrets = collectSecretStrings(options.workspaceRoot, appId);
      const redactedFields = entry.fields
        ? (redactSecrets(redact(entry.fields) as Record<string, unknown>, secrets) as Record<
            string,
            unknown
          >)
        : undefined;
      const message = redactSecretString(entry.message, secrets);
      const logEntry: FunctionLogEntry = {
        at: new Date().toISOString(),
        level: entry.level,
        message,
        contractId,
        ...(entry.correlationId !== undefined ? { correlationId: entry.correlationId } : {}),
        ...(entry.invocationId !== undefined ? { invocationId: entry.invocationId } : {}),
        ...(redactedFields !== undefined ? { fields: redactedFields } : {}),
      };
      pushLog(logEntry);
    };

  const invokeFunction = async (input: InvokeFunctionInput): Promise<JsonValue> => {
    const correlationId = input.correlationId ?? newId('cor');
    const depth = input.caller.depth ?? 0;
    if (depth > MAX_NESTED_DEPTH || depth > MAX_INVOCATION_DEPTH) {
      throw new PlatformError('PERMISSION_DENIED', 'Invocation depth limit exceeded', {
        correlationId,
        details: { depth, max: MAX_NESTED_DEPTH },
      });
    }

    options.functions.refresh();
    const fn = options.functions.resolveVersion(input.contractId, input.version);
    const callStack = input.callStack ?? [];
    if (callStack.includes(`${fn.contractId}@${fn.version}`)) {
      throw new PlatformError('PERMISSION_DENIED', 'Invocation cycle detected', {
        correlationId,
        details: { cycle: [...callStack, `${fn.contractId}@${fn.version}`] },
      });
    }

    // Policy: actor must be allowed to invoke function/<id>
    const roles =
      input.caller.actor.kind === 'user' ? loadRoles(options.db, input.caller.actor.id) : [];
    const summary = actorSummary(input.caller.actor);
    const auth: InvokeAuth = {
      userId: summary.userId,
      roles,
      serviceId: summary.serviceId,
      installationOnly: input.anonymous === true && input.caller.actor.kind === 'system',
    };

    if (input.caller.actor.kind === 'user') {
      const decision = options.policy.decideScope(
        {
          ...input.caller,
          installationId: (input.caller.installationId ?? fn.installationId) as never,
        },
        roles,
        `function/${fn.contractId}`,
        'invoke',
      );
      // Top-level: user grant OR owner builtins. Nested: still check.
      if (!decision.allow) {
        // Also allow when installation grant covers invoke and user is owner-equivalent via builtins
        const userOnly = options.policy.decide(
          { userId: input.caller.actor.id, roles },
          `function/${fn.contractId}`,
          'invoke',
        );
        if (!userOnly.allow) {
          throw new PlatformError('PERMISSION_DENIED', 'You do not have permission to do this', {
            correlationId,
          });
        }
      }
    } else if (input.caller.actor.kind === 'service') {
      // API-key callers: service ∩ installation grants (default deny; scope was checked at the boundary).
      const decision = options.policy.decideScope(
        {
          ...input.caller,
          installationId: (input.caller.installationId ?? fn.installationId) as never,
        },
        [],
        `function/${fn.contractId}`,
        'invoke',
      );
      if (!decision.allow) {
        throw new PlatformError('PERMISSION_DENIED', 'You do not have permission to do this', {
          correlationId,
        });
      }
    } else if (input.caller.actor.kind !== 'system') {
      throw new PlatformError('PERMISSION_DENIED', 'You do not have permission to do this', {
        correlationId,
      });
    }

    // Nested: caller app must declare dependency + have invocation grant
    if (depth > 0 && input.caller.installationId) {
      const active = options.functions.getActiveRelease();
      const callerPin = active?.apps.find((a) => {
        const inst = options.functions.getInstallationId(a.appId);
        return inst === input.caller.installationId;
      });
      if (!callerPin) {
        throw new PlatformError('PERMISSION_DENIED', 'Caller installation is not active', {
          correlationId,
        });
      }
      const callerPublished = options.registry.getVersion(callerPin.appId, callerPin.version);
      const ranges = callerPublished?.manifest.dependencies.functions ?? [];
      if (!pinHasFunctionDependency(callerPin, fn.contractId, fn.version, ranges)) {
        throw new PlatformError(
          'PERMISSION_DENIED',
          'Function dependency is not declared by the caller',
          { correlationId, details: { contractId: fn.contractId } },
        );
      }
      if (!hasInvocationGrant(callerPin.grantsApproved, fn.contractId)) {
        throw new PlatformError(
          'PERMISSION_DENIED',
          'Caller installation lacks invoke grant for target function',
          { correlationId, details: { contractId: fn.contractId } },
        );
      }
    }

    assertValidInput(fn.inputSchema, input.input, correlationId);

    let deadlineMs = input.deadlineMs ?? fn.deadline.defaultMs ?? DEFAULT_FUNCTION_DEADLINE_MS;
    if (deadlineMs > fn.deadline.maxMs || deadlineMs > MAX_FUNCTION_DEADLINE_MS) {
      deadlineMs = Math.min(fn.deadline.maxMs, MAX_FUNCTION_DEADLINE_MS);
    }
    if (input.parentDeadlineAt !== undefined) {
      const remaining = Math.max(1, input.parentDeadlineAt - Date.now());
      deadlineMs = Math.min(deadlineMs, remaining);
    }
    const deadlineAt = Date.now() + deadlineMs;

    // Idempotency: only for functions declared idempotent (or trusted system delivery).
    let inputDigest: string | undefined;
    let idempotencyScope: IdempotencyScope | undefined;
    if (input.idempotencyKey !== undefined) {
      const systemDelivery =
        input.systemDeliveryIdempotency === true && input.caller.actor.kind === 'system';
      if (!fn.retry.idempotent && !systemDelivery) {
        throw new PlatformError(
          'INVALID_REQUEST',
          'Idempotency key is only valid for idempotent functions',
          { correlationId },
        );
      }
      const actor = actorScope(input.caller.actor);
      idempotencyScope = {
        installationId: fn.installationId,
        functionId: fn.contractId,
        version: fn.version,
        actorKind: actor.actorKind,
        actorId: actor.actorId,
      };
      inputDigest = options.idempotency.inputDigest(input.input);
      const began = options.idempotency.begin(idempotencyScope, input.idempotencyKey, inputDigest);
      if (began.kind === 'replay') return began.output;
    }

    const release = options.functions.getActiveRelease();
    if (!release || release.releaseId !== fn.releaseId) {
      if (input.idempotencyKey !== undefined && idempotencyScope !== undefined) {
        options.idempotency.release(idempotencyScope, input.idempotencyKey);
      }
      throw new PlatformError('CONFLICT', 'Active release changed during invoke', {
        correlationId,
      });
    }
    options.registry.pinInvocation(fn.releaseId);
    const invocationId = `inv_${newId('cor').slice(4)}`;

    try {
      const output = await options.supervisor.invoke({
        key: {
          installationId: fn.installationId,
          appVersion: fn.appVersion,
          artifactDigest: fn.artifactDigest,
        },
        artifactsRoot: options.artifactsRoot,
        functionId: fn.contractId,
        input: input.input,
        correlationId,
        invocationId,
        deadlineMs,
        auth: { userId: auth.userId, roles: auth.roles, serviceId: auth.serviceId },
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        onLog: logSinkFor(fn.contractId, fn.appId),
        onCtxCall: async (call) => {
          return handleCtxCall({
            call,
            fn,
            caller: {
              ...input.caller,
              installationId: fn.installationId as never,
              releaseId: fn.releaseId as never,
              depth: depth + 1,
              actor: input.caller.actor,
            },
            auth,
            correlationId,
            causationEventId: input.causationEventId,
            deadlineAt,
            callStack: [...callStack, `${fn.contractId}@${fn.version}`],
            invokeNested: invokeFunction,
            options,
          });
        },
      });

      assertOutputBounded(output);
      assertValidOutput(fn.outputSchema, output, correlationId);

      if (
        input.idempotencyKey !== undefined &&
        inputDigest !== undefined &&
        idempotencyScope !== undefined
      ) {
        options.idempotency.complete(idempotencyScope, input.idempotencyKey, inputDigest, output);
      }
      return output;
    } catch (err) {
      if (input.idempotencyKey !== undefined && idempotencyScope !== undefined) {
        // Same-process known failure: release the claim so the caller may retry with the same key.
        // Crash/restart leaves in_progress → maintain() promotes to failed_ambiguous (no auto-retry).
        options.idempotency.release(idempotencyScope, input.idempotencyKey);
      }
      throw err;
    } finally {
      options.registry.unpinInvocation(fn.releaseId);
    }
  };

  const invokeHttpRoute = async (input: InvokeHttpRouteInput): Promise<IpcHttpResponse> => {
    const correlationId = input.correlationId ?? newId('cor');
    const { route } = input;
    const actor = input.caller.actor;
    // Boundary code (app-http-routes) already authenticated + authorized the caller: session user,
    // API-key service principal, or explicitly anonymous (`authMode: 'none'`, system actor).
    if (actor.kind === 'system' && input.anonymous !== true) {
      throw new PlatformError('PERMISSION_DENIED', 'You do not have permission to do this', {
        correlationId,
      });
    }
    const summary = actorSummary(actor);
    const auth: InvokeAuth = {
      userId: summary.userId,
      roles: actor.kind === 'user' ? loadRoles(options.db, actor.id) : [],
      serviceId: summary.serviceId,
      installationOnly: actor.kind === 'system',
    };

    const release = options.functions.getActiveRelease();
    if (!release || release.releaseId !== route.releaseId) {
      throw new PlatformError('CONFLICT', 'Active release changed during request', {
        correlationId,
      });
    }
    const deadlineMs = Math.min(
      input.deadlineMs ?? DEFAULT_FUNCTION_DEADLINE_MS,
      MAX_FUNCTION_DEADLINE_MS,
    );
    const deadlineAt = Date.now() + deadlineMs;
    // Capability gating reuses the function ctx dispatcher; the app-level `requires` is the declaration.
    const fn: RegisteredFunction = {
      contractId: route.routeId,
      version: route.routeVersion,
      appId: route.appId,
      appVersion: route.appVersion,
      installationId: route.installationId,
      artifactDigest: route.artifactDigest,
      releaseId: route.releaseId,
      inputSchema: {},
      inputDigest: '',
      outputSchema: {},
      outputDigest: '',
      errors: [],
      requires: route.requires,
      effects: ['read', 'write'],
      permissionScope: {
        allowedGrants: [],
        approvedInstallationGrants: [],
        declaredAccess: [],
      },
      retry: { idempotent: false, allowAutomaticRetry: false },
      deadline: { defaultMs: DEFAULT_FUNCTION_DEADLINE_MS, maxMs: MAX_FUNCTION_DEADLINE_MS },
      resolvedDependencies: [],
      dependencyFunctionRanges: [],
    };
    options.registry.pinInvocation(route.releaseId);
    const invocationId = `inv_${newId('cor').slice(4)}`;
    try {
      const output = await options.supervisor.invoke({
        key: {
          installationId: route.installationId,
          appVersion: route.appVersion,
          artifactDigest: route.artifactDigest,
        },
        artifactsRoot: options.artifactsRoot,
        functionId: route.routeId,
        input: null,
        correlationId,
        invocationId,
        deadlineMs,
        auth: { userId: auth.userId, roles: auth.roles, serviceId: auth.serviceId },
        http: { ...input.request, routeKey: route.routeKey },
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        onLog: logSinkFor(route.routeId, route.appId),
        onCtxCall: async (call) =>
          handleCtxCall({
            call,
            fn,
            caller: {
              ...input.caller,
              installationId: route.installationId as never,
              releaseId: route.releaseId as never,
              depth: 1,
              actor,
            },
            auth,
            correlationId,
            causationEventId: undefined,
            deadlineAt,
            callStack: [`${route.routeId}@${route.routeVersion}`],
            invokeNested: invokeFunction,
            options,
          }),
      });
      assertOutputBounded(output);
      return parseHttpResponse(output, correlationId);
    } finally {
      options.registry.unpinInvocation(route.releaseId);
    }
  };

  return {
    invokeFunction,
    invokeHttpRoute,
    asDispatcher(): DispatcherPort {
      return {
        async dispatch(envelope: InvocationEnvelope, signal: AbortSignal): Promise<JsonValue> {
          return invokeFunction({
            caller: envelope.scope,
            contractId: envelope.request.target.id,
            ...(envelope.request.target.version !== undefined
              ? { version: envelope.request.target.version }
              : {}),
            input: envelope.request.input,
            ...(envelope.request.idempotencyKey !== undefined
              ? { idempotencyKey: envelope.request.idempotencyKey }
              : {}),
            ...(envelope.request.deadlineMs !== undefined
              ? { deadlineMs: envelope.request.deadlineMs }
              : {}),
            correlationId: envelope.request.correlationId,
            signal,
          });
        },
      };
    },
    recentLogs(limit = 100) {
      return logs.slice(-limit);
    },
  };
}

const RESPONSE_HEADER_ALLOW = new Set([
  'content-type',
  'cache-control',
  'etag',
  'last-modified',
  'location',
  'retry-after',
  'vary',
  'content-language',
  'link',
]);
/** `application/json`, `text/plain`, `text/csv` only — never HTML/XML/script from the control-plane origin. */
const RESPONSE_CONTENT_TYPE = /^(application\/json|text\/plain|text\/csv)\s*(;[^\r\n]*)?$/i;

/** Validate a child's normalized response; drops disallowed headers, rejects unsafe content types. */
function parseHttpResponse(output: JsonValue, correlationId: string): IpcHttpResponse {
  const bad = (): PlatformError =>
    new PlatformError('INTERNAL', 'Route handler returned an invalid response', { correlationId });
  if (output === null || typeof output !== 'object' || Array.isArray(output)) throw bad();
  const rec = output as { [key: string]: JsonValue };
  const status = rec['status'];
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 200 || status > 599) {
    throw bad();
  }
  const headers: { [key: string]: string } = {};
  const rawHeaders = rec['headers'];
  if (rawHeaders !== null && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [name, value] of Object.entries(rawHeaders)) {
      const key = name.toLowerCase();
      if (typeof value !== 'string' || value.length > 2048 || /[\r\n\0]/.test(value)) continue;
      if (!RESPONSE_HEADER_ALLOW.has(key) && !/^x-[a-z0-9-]{1,64}$/.test(key)) continue;
      if (key === 'x-content-type-options' || key === 'x-csrf-token') continue;
      if (key === 'content-type' && !RESPONSE_CONTENT_TYPE.test(value)) throw bad();
      headers[key] = value;
    }
  }
  const out: { status: number; headers: { [key: string]: string }; body?: JsonValue } = {
    status,
    headers,
  };
  if (rec['body'] !== undefined) out.body = rec['body'] as JsonValue;
  return out;
}

function collectSecretStrings(workspaceRoot: string, appId: string): Set<string> {
  const secrets = new Set<string>();
  const safeApp = appId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const dir = join(workspaceRoot, '.platform', 'secrets', safeApp);
  if (!existsSync(dir)) return secrets;
  try {
    for (const name of readdirSync(dir)) {
      try {
        const raw = readFileSync(join(dir, name), 'utf8');
        if (name.endsWith('.secret')) {
          walkSecrets(raw, secrets);
          continue;
        }
        if (!name.endsWith('.json')) continue;
        const parsed = JSON.parse(raw) as unknown;
        walkSecrets(parsed, secrets);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return secrets;
}

function walkSecrets(value: unknown, out: Set<string>): void {
  if (typeof value === 'string' && value.length >= 4) out.add(value);
  else if (Array.isArray(value)) for (const v of value) walkSecrets(v, out);
  else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) walkSecrets(v, out);
  }
}

function redactSecretString(text: string, secrets: ReadonlySet<string>): string {
  let out = text;
  for (const s of secrets) {
    if (s.length >= 4 && out.includes(s)) out = out.split(s).join('[redacted]');
  }
  return out;
}

function redactSecrets(value: unknown, secrets: ReadonlySet<string>): unknown {
  if (typeof value === 'string') return redactSecretString(value, secrets);
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, secrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactSecrets(v, secrets);
    return out;
  }
  return value;
}

async function handleCtxCall(args: {
  call: {
    readonly id: string;
    readonly invocationId: string;
    readonly correlationId: string | undefined;
    readonly method: string;
    readonly args: readonly JsonValue[];
  };
  fn: RegisteredFunction;
  caller: CallerScope;
  auth: InvokeAuth;
  correlationId: string;
  causationEventId: string | undefined;
  deadlineAt: number;
  callStack: readonly string[];
  invokeNested: (input: InvokeFunctionInput) => Promise<JsonValue>;
  options: FunctionInvokerOptions;
}): Promise<JsonValue> {
  const {
    call,
    fn,
    caller,
    auth,
    correlationId,
    causationEventId,
    deadlineAt,
    callStack,
    invokeNested,
    options,
  } = args;
  const method = call.method;

  if (method === 'config.get') {
    requireCapability(fn, 'config');
    const key = String(call.args[0] ?? '');
    return readConfigValue(options.workspaceRoot, fn.appId, key, false);
  }
  if (method === 'config.getSecret') {
    requireCapability(fn, 'config');
    // Secrets only for the owning app — already scoped by fn.appId from trusted dispatch.
    return readConfigValue(options.workspaceRoot, fn.appId, String(call.args[0] ?? ''), true);
  }
  if (method === 'apps.call') {
    requireCapability(fn, 'apps');
    if (auth.installationOnly) {
      throw new PlatformError('PERMISSION_DENIED', 'Anonymous callers cannot call other apps', {
        correlationId,
      });
    }
    const contractId = String(call.args[0] ?? '');
    const input = (call.args[1] ?? null) as JsonValue;
    const opts = (call.args[2] ?? {}) as { version?: string; idempotencyKey?: string };
    return invokeNested({
      caller,
      contractId,
      ...(typeof opts.version === 'string' ? { version: opts.version } : {}),
      input,
      ...(typeof opts.idempotencyKey === 'string' ? { idempotencyKey: opts.idempotencyKey } : {}),
      correlationId,
      ...(causationEventId !== undefined ? { causationEventId } : {}),
      parentDeadlineAt: deadlineAt,
      callStack,
    });
  }
  if (method === 'db.execute') {
    requireCapability(fn, 'db');
    if (!auth.userId && !auth.serviceId && !auth.installationOnly) {
      throw new PlatformError('UNAUTHENTICATED', 'db requires a user or service actor');
    }
    const database = String(call.args[0] ?? '');
    const schemaId = String(call.args[1] ?? '');
    const query = call.args[2];
    // `schema@version` pins the contract the app was generated against. The bridge executes only when
    // that version is the deployed one; otherwise it fails with CAPABILITY_UNAVAILABLE (no silent drift).
    const at = schemaId.lastIndexOf('@');
    const schema = at > 0 ? schemaId.slice(0, at) : schemaId;
    const pinned = at > 0 ? schemaId.slice(at + 1) : '';
    const result = await options.data.execute(
      {
        ...(auth.userId !== null ? { userId: auth.userId } : {}),
        ...(auth.serviceId !== null ? { serviceId: auth.serviceId } : {}),
        roles: auth.roles,
        installationId: fn.installationId,
      },
      {
        database,
        schemaId: schema,
        query,
        ...(pinned.length > 0 ? { consumerVersion: pinned } : {}),
      },
    );
    // Ensure JSON-safe
    return JSON.parse(JSON.stringify(result)) as JsonValue;
  }
  if (method === 'events.emit') {
    requireCapability(fn, 'events');
    const events = options.eventsRef?.current;
    if (!events) {
      throw capabilityUnavailable('events', 'events service is not running');
    }
    const eventType = String(call.args[0] ?? '');
    const payload = call.args[1] ?? null;
    const opts = (call.args[2] ?? {}) as {
      version?: string;
      partitionKey?: string;
      correlationId?: string;
      causationId?: string;
    };
    const published = options.registry.getVersion(fn.appId, fn.appVersion);
    const declared = published?.manifest.provides.events.map((e) => e.id) ?? [];
    const result = events.emit({
      eventType,
      payload,
      declaredEventTypes: declared,
      producerInstallationId: fn.installationId,
      producerAppId: fn.appId,
      ...(typeof opts.version === 'string' ? { version: opts.version } : {}),
      ...(typeof opts.partitionKey === 'string' ? { partitionKey: opts.partitionKey } : {}),
      ...(typeof opts.correlationId === 'string' ? { correlationId: opts.correlationId } : {}),
      ...(causationEventId !== undefined
        ? { causationId: causationEventId }
        : typeof opts.causationId === 'string'
          ? { causationId: opts.causationId }
          : {}),
    });
    return { eventId: result.eventId };
  }
  if (method === 'jobs.enqueue') {
    requireCapability(fn, 'events');
    const events = options.eventsRef?.current;
    if (!events) {
      throw capabilityUnavailable('events', 'events service is not running');
    }
    const handlerFunctionId = String(call.args[0] ?? '');
    const payload = call.args[1] ?? null;
    const opts = (call.args[2] ?? {}) as {
      runAt?: string;
      delayMs?: number;
      dedupeKey?: string;
      maxAttempts?: number;
    };
    const result = events.enqueueJob({
      installationId: fn.installationId,
      appId: fn.appId,
      handlerFunctionId,
      payload,
      ...(typeof opts.runAt === 'string' ? { runAt: opts.runAt } : {}),
      ...(typeof opts.delayMs === 'number' ? { delayMs: opts.delayMs } : {}),
      ...(typeof opts.dedupeKey === 'string' ? { dedupeKey: opts.dedupeKey } : {}),
      ...(typeof opts.maxAttempts === 'number' ? { maxAttempts: opts.maxAttempts } : {}),
    });
    return { jobId: result.jobId };
  }

  if (method === 'workflows.start') {
    requireCapability(fn, 'workflows');
    const workflows = options.workflowsRef?.current;
    if (!workflows) {
      throw capabilityUnavailable('workflows', 'workflows service is not running');
    }
    const workflowId = String(call.args[0] ?? '');
    const payload = call.args[1] ?? {};
    const opts = (call.args[2] ?? {}) as { version?: string; dedupeKey?: string };
    const version =
      typeof opts.version === 'string'
        ? opts.version
        : (options.registry
            .getVersion(fn.appId, fn.appVersion)
            ?.manifest.provides.workflows.find((w) => w.id === workflowId)?.version ?? '1.0.0');
    const actorUserId = auth.userId ?? undefined;
    const result = await workflows.start({
      workflowId,
      version,
      installationId: fn.installationId,
      appId: fn.appId,
      input: payload,
      triggerKind: 'ctx',
      ...(actorUserId !== undefined ? { actorUserId } : {}),
      ...(typeof opts.dedupeKey === 'string' ? { dedupeKey: opts.dedupeKey } : {}),
    });
    return { runId: result.runId };
  }

  if (method === 'users.get') {
    requireCapability(fn, 'users');
    const userId = String(call.args[0] ?? '');
    const user = getUser(options.db, userId);
    if (!user) return null;
    return {
      id: user.id,
      displayName: user.displayName,
      roles: user.roles,
      disabled: user.disabledAt !== null,
    };
  }
  if (method === 'users.list') {
    requireCapability(fn, 'users');
    const opts = (call.args[0] ?? {}) as { limit?: number; cursor?: string };
    const limit = Math.min(Math.max(1, opts.limit ?? 50), 100);
    const all = listUsers(options.db)
      .map((u) => ({
        id: u.id,
        displayName: u.displayName,
        roles: u.roles,
        disabled: u.disabledAt !== null,
      }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    let start = 0;
    if (typeof opts.cursor === 'string' && opts.cursor.length > 0) {
      const idx = all.findIndex((u) => u.id === opts.cursor);
      start = idx >= 0 ? idx + 1 : 0;
    }
    const page = all.slice(start, start + limit);
    const next = all[start + limit];
    return JSON.parse(
      JSON.stringify({
        users: page,
        ...(next ? { nextCursor: page[page.length - 1]?.id } : {}),
      }),
    ) as JsonValue;
  }
  if (method === 'permissions.list') {
    requireCapability(fn, 'permissions');
    if (!auth.userId) return [];
    return options.policy.permissionsFor({ userId: auth.userId, roles: auth.roles });
  }
  if (method === 'permissions.has') {
    requireCapability(fn, 'permissions');
    if (!auth.userId) return false;
    const permission = String(call.args[0] ?? '');
    const [resource, operation] = permission.split(':');
    const ops = new Set(['read', 'create', 'update', 'delete', 'invoke', 'admin']);
    if (!resource || !operation || !ops.has(operation)) return false;
    return options.policy.decide(
      { userId: auth.userId, roles: auth.roles },
      resource,
      operation as 'read' | 'create' | 'update' | 'delete' | 'invoke' | 'admin',
    ).allow;
  }

  if (method === 'storage.put') {
    requireCapability(fn, 'storage');
    if (!options.storage) throw capabilityUnavailable('storage', 'storage service is not running');
    const payload = (call.args[0] ?? {}) as {
      bytesBase64?: string;
      contentType?: string;
      fileName?: string;
    };
    if (typeof payload.bytesBase64 !== 'string') {
      throw new PlatformError('VALIDATION_FAILED', 'storage.put requires bytesBase64');
    }
    const data = Buffer.from(payload.bytesBase64, 'base64');
    const result = await options.storage.put({
      installationId: fn.installationId,
      appId: fn.appId,
      actorUserId: auth.userId,
      data: new Uint8Array(data),
      ...(typeof payload.contentType === 'string' ? { contentType: payload.contentType } : {}),
      ...(typeof payload.fileName === 'string' ? { fileName: payload.fileName } : {}),
    });
    return result;
  }
  if (method === 'storage.stat') {
    requireCapability(fn, 'storage');
    if (!options.storage) throw capabilityUnavailable('storage', 'storage service is not running');
    const fileId = String(call.args[0] ?? '');
    const row = options.storage.stat(fn.installationId, fileId);
    if (!row) return null;
    return {
      fileId: row.id,
      digest: row.digest,
      size: row.sizeBytes,
      contentType: row.contentType,
      fileName: row.fileName,
    };
  }
  if (method === 'storage.createDownloadRef') {
    requireCapability(fn, 'storage');
    if (!options.storage) throw capabilityUnavailable('storage', 'storage service is not running');
    const fileId = String(call.args[0] ?? '');
    const opts = (call.args[1] ?? {}) as { ttlSeconds?: number };
    return options.storage.createDownloadRef(
      fn.installationId,
      fileId,
      typeof opts.ttlSeconds === 'number' ? opts.ttlSeconds : undefined,
    );
  }
  if (method === 'storage.readByRef') {
    requireCapability(fn, 'storage');
    if (!options.storage) throw capabilityUnavailable('storage', 'storage service is not running');
    const ref = String(call.args[0] ?? '');
    const result = options.storage.readByRef(fn.installationId, ref);
    return {
      bytesBase64: Buffer.from(result.bytes).toString('base64'),
      object: {
        fileId: result.object.id,
        digest: result.object.digest,
        size: result.object.sizeBytes,
        contentType: result.object.contentType,
        fileName: result.object.fileName,
      },
    };
  }
  if (method === 'storage.delete') {
    requireCapability(fn, 'storage');
    if (!options.storage) throw capabilityUnavailable('storage', 'storage service is not running');
    options.storage.delete(fn.installationId, String(call.args[0] ?? ''));
    return { ok: true };
  }

  if (method === 'cache.get') {
    requireCapability(fn, 'cache');
    return cacheGet(options.db, fn.installationId, String(call.args[0] ?? ''), new Date());
  }
  if (method === 'cache.set') {
    requireCapability(fn, 'cache');
    const key = String(call.args[0] ?? '');
    const value = call.args[1] ?? null;
    const opts = (call.args[2] ?? {}) as { ttlSeconds?: number };
    const ttl = Math.min(
      Math.max(1, opts.ttlSeconds ?? DEFAULT_CACHE_TTL_SECONDS),
      MAX_CACHE_TTL_SECONDS,
    );
    cacheSet(options.db, {
      installationId: fn.installationId,
      key,
      value,
      ttlSeconds: ttl,
      now: new Date(),
    });
    return { ok: true };
  }
  if (method === 'cache.delete') {
    requireCapability(fn, 'cache');
    cacheDelete(options.db, fn.installationId, String(call.args[0] ?? ''));
    return { ok: true };
  }

  if (method === 'notifications.enqueue') {
    requireCapability(fn, 'notifications');
    const payload = (call.args[0] ?? {}) as { userId?: string; title?: string; body?: string };
    if (typeof payload.userId !== 'string' || typeof payload.title !== 'string') {
      throw new PlatformError(
        'VALIDATION_FAILED',
        'notifications.enqueue requires userId and title',
      );
    }
    const id = `ntf_${randomBytes(12).toString('hex')}`;
    insertNotification(options.db, {
      id,
      userId: payload.userId,
      installationId: fn.installationId,
      appId: fn.appId,
      title: payload.title.slice(0, 200),
      ...(typeof payload.body === 'string' ? { body: payload.body.slice(0, 2000) } : {}),
      now: new Date(),
    });
    // Audit attribution is server-side (trusted auth), never from child payload.
    options.logger.log('info', 'notification.enqueued', {
      notificationId: id,
      installationId: fn.installationId,
      appId: fn.appId,
      actorUserId: auth.userId,
      targetUserId: payload.userId,
    });
    return { notificationId: id };
  }

  if (method === 'realtime.publish') {
    requireCapability(fn, 'realtime');
    if (!options.realtime) {
      throw capabilityUnavailable('realtime', 'realtime hub is not running');
    }
    const channel = String(call.args[0] ?? '');
    const payload = (call.args[1] ?? null) as JsonValue;
    options.realtime.publish({
      installationId: fn.installationId,
      channel,
      payload,
      actorUserId: auth.userId,
    });
    return { ok: true };
  }

  if (method === 'email.send') {
    requireCapability(fn, 'email');
    if (!options.fixtures) throw capabilityUnavailable('email', 'fixtures not configured');
    const payload = (call.args[0] ?? {}) as { to?: string; subject?: string; body?: string };
    if (
      typeof payload.to !== 'string' ||
      typeof payload.subject !== 'string' ||
      typeof payload.body !== 'string'
    ) {
      throw new PlatformError('VALIDATION_FAILED', 'email.send requires to, subject, body');
    }
    return options.fixtures.emailSend({
      installationId: fn.installationId,
      appId: fn.appId,
      to: payload.to,
      subject: payload.subject,
      body: payload.body,
    });
  }
  if (method === 'ai.generate') {
    requireCapability(fn, 'ai');
    if (!options.fixtures) throw capabilityUnavailable('ai', 'fixtures not configured');
    const payload = (call.args[0] ?? {}) as { prompt?: string };
    if (typeof payload.prompt !== 'string') {
      throw new PlatformError('VALIDATION_FAILED', 'ai.generate requires prompt');
    }
    return options.fixtures.aiGenerate({
      installationId: fn.installationId,
      appId: fn.appId,
      prompt: payload.prompt,
    });
  }
  if (method === 'http.request') {
    requireCapability(fn, 'http');
    if (!options.fixtures) throw capabilityUnavailable('http', 'fixtures not configured');
    const payload = (call.args[0] ?? {}) as {
      method?: string;
      url?: string;
      headers?: Record<string, string>;
      body?: JsonValue;
    };
    if (typeof payload.method !== 'string' || typeof payload.url !== 'string') {
      throw new PlatformError('VALIDATION_FAILED', 'http.request requires method and url');
    }
    return options.fixtures.httpRequest({
      installationId: fn.installationId,
      appId: fn.appId,
      method: payload.method,
      url: payload.url,
      ...(payload.headers ? { headers: payload.headers } : {}),
      ...(payload.body !== undefined ? { body: payload.body } : {}),
    });
  }
  if (method === 'connections.get') {
    requireCapability(fn, 'connections');
    if (!options.fixtures) throw capabilityUnavailable('connections', 'fixtures not configured');
    return options.fixtures.connectionsGet({
      installationId: fn.installationId,
      appId: fn.appId,
      connectionId: String(call.args[0] ?? ''),
    });
  }

  throw capabilityUnavailable(method, 'unknown ctx method');
}
