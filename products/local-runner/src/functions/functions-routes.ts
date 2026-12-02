/**
 * Function HTTP surfaces:
 * - `POST /api/functions/invoke` — enforced per the function's declared `authMode` (ADR-0013):
 *   `session` (default): session + CSRF; optional `as` persona only in testMode.
 *   `api-key`: `Authorization: Bearer pak_…`, key must belong to the function's app and scope it.
 *   `none`: anonymous; requires an approved installation `invoke` grant; evaluated with installation grants only.
 * - `/_admin/functions/invoke` and `/_admin/functions/logs` (CLI admin key)
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  FunctionId,
  PlatformError,
  callerScopeSchema,
  isJsonValue,
  jsonValueSchema,
  type JsonValue,
  newId,
  type WorkspaceId,
  type EnvironmentId,
} from '@meitheal/contracts';
import { apiKeyAllowsFunction, getUser, listUsers, verifyCsrf } from '@meitheal/adapter-sqlite';
import type { AuthRoutes } from '../auth/auth-routes.js';
import { authenticateApiKey, denied, markKeyUsed, unauthenticated } from '../auth/api-key-auth.js';
import { hasInvocationGrant, type FunctionsRegistry } from './functions-registry.js';
import { parse, readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';
import type { PolicyService } from '../auth/policy-service.js';
import type { FunctionInvoker } from './functions-invoke.js';

export interface FunctionRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  policy: PolicyService;
  invoker: FunctionInvoker;
  functions: FunctionsRegistry;
  workspaceId: WorkspaceId;
  environmentId: EnvironmentId;
  logger: Logger;
  testMode: boolean;
}

export interface FunctionRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

const MAX_BODY = 256 * 1024;

const invokeBody = z
  .object({
    contractId: FunctionId,
    version: z.string().min(1).max(64).optional(),
    input: jsonValueSchema,
    idempotencyKey: z.string().min(1).max(128).optional(),
    deadlineMs: z
      .number()
      .int()
      .min(1)
      .max(15 * 60 * 1000)
      .optional(),
    /** Authorized persona selection — accepted only when the runner is in testMode. */
    as: z.string().min(1).max(100).optional(),
  })
  .strict();

const adminInvokeBody = invokeBody;

export function createFunctionRoutes(options: FunctionRoutesOptions): FunctionRoutes {
  const { auth, policy, invoker, logger, db, testMode } = options;

  /** Declared auth mode of the target function; unresolvable targets fall back to `session` (default deny). */
  function authModeOf(body: z.infer<typeof invokeBody>): {
    mode: 'session' | 'none' | 'api-key';
    fn?: ReturnType<FunctionsRegistry['resolveVersion']>;
  } {
    try {
      const fn = options.functions.resolveVersion(body.contractId, body.version);
      return { mode: fn.authMode ?? 'session', fn };
    } catch {
      return { mode: 'session' };
    }
  }

  const auditInvoke = (entry: {
    actorKind: 'user' | 'service' | 'system';
    actorId: string | null;
    action: string;
    contractId: string;
    outcome: 'success' | 'denied' | 'failure';
    correlationId: string;
    details: Record<string, unknown>;
  }): void => {
    db.prepare(
      `INSERT INTO audit_records (at, actor_kind, actor_id, action, resource, outcome, correlation_id, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      new Date().toISOString(),
      entry.actorKind,
      entry.actorId,
      entry.action,
      `function/${entry.contractId}`.slice(0, 256),
      entry.outcome,
      entry.correlationId,
      JSON.stringify(entry.details),
    );
  };

  async function invokeWith(
    body: z.infer<typeof invokeBody>,
    scope: ReturnType<typeof callerScopeSchema.parse>,
    correlationId: string,
    extra: { anonymous?: boolean },
  ): Promise<JsonValue> {
    const output = await invoker.invokeFunction({
      caller: scope,
      contractId: body.contractId,
      ...(body.version !== undefined ? { version: body.version } : {}),
      input: body.input,
      ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
      ...(body.deadlineMs !== undefined ? { deadlineMs: body.deadlineMs } : {}),
      ...(extra.anonymous === true ? { anonymous: true } : {}),
      correlationId,
    });
    if (!isJsonValue(output)) {
      throw new PlatformError('INTERNAL', 'Function returned a non-JSON value');
    }
    return output;
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
    }
    // The body names the target, and the target's declared authMode decides how to authenticate. Body
    // errors are deferred until after authentication so unauthenticated callers still get 401 first.
    let rawBody: unknown;
    let bodyError: unknown;
    try {
      rawBody = await readJsonBody(req, MAX_BODY);
    } catch (err) {
      bodyError = err;
    }
    const parsed = bodyError === undefined ? invokeBody.safeParse(rawBody) : undefined;
    const target =
      parsed?.success === true ? authModeOf(parsed.data) : { mode: 'session' as const };

    if (target.mode === 'api-key' && parsed?.success === true && target.fn) {
      return handleApiKey(res, req, parsed.data, target.fn);
    }
    if (target.mode === 'none' && parsed?.success === true && target.fn) {
      return handleAnonymous(res, parsed.data, target.fn);
    }

    const actor = auth.authenticate(req);
    const sessionToken = auth.sessionToken(req);
    if (!actor || !sessionToken) {
      throw new PlatformError('UNAUTHENTICATED', 'Authentication required');
    }
    auth.requireOwnOrigin(req);
    const csrf = req.headers['x-csrf-token'];
    if (!verifyCsrf(sessionToken, typeof csrf === 'string' ? csrf : undefined)) {
      throw new PlatformError('PERMISSION_DENIED', 'Missing or invalid CSRF token');
    }
    if (bodyError !== undefined) throw bodyError;
    const body = parse(invokeBody, rawBody);

    let userId = actor.user.id;
    if (body.as !== undefined) {
      if (!testMode) {
        throw new PlatformError(
          'PERMISSION_DENIED',
          'Invoking as another user is only available in test mode',
        );
      }
      const target = getUser(db, body.as);
      if (!target || target.disabledAt !== null) {
        throw new PlatformError('NOT_FOUND', 'Unknown user');
      }
      userId = target.id;
    }
    const user = getUser(db, userId);
    if (!user || user.disabledAt !== null) {
      throw new PlatformError('NOT_FOUND', 'Unknown user');
    }

    policy.require({ userId: user.id, roles: user.roles }, `function/${body.contractId}`, 'invoke');
    const correlationId = newId('cor');
    const scope = callerScopeSchema.parse({
      workspaceId: options.workspaceId,
      environmentId: options.environmentId,
      actor: { kind: 'user', id: user.id },
      depth: 0,
    });
    const output = await invokeWith(body, scope, correlationId, {});
    db.prepare(
      `INSERT INTO audit_records (at, actor_kind, actor_id, action, resource, outcome, correlation_id, details_json)
       VALUES (?, 'user', ?, 'function.invoke', ?, 'success', ?, ?)`,
    ).run(
      new Date().toISOString(),
      user.id,
      `function/${body.contractId}`.slice(0, 256),
      correlationId,
      JSON.stringify({ version: body.version ?? null, as: body.as ?? null }),
    );
    send(res, 200, { ok: true, data: { output, correlationId } });
    return true;
  }

  /** `authMode: 'api-key'`: control-plane key → service principal, scoped to this function's app. */
  async function handleApiKey(
    res: ServerResponse,
    req: IncomingMessage,
    body: z.infer<typeof invokeBody>,
    fn: NonNullable<ReturnType<typeof authModeOf>['fn']>,
  ): Promise<boolean> {
    if (body.as !== undefined) {
      throw new PlatformError('INVALID_REQUEST', '"as" is not valid for API-key invocations');
    }
    const outcome = authenticateApiKey(db, req);
    const correlationId = newId('cor');
    if (outcome.kind !== 'ok') {
      if (outcome.kind === 'invalid') {
        auditInvoke({
          actorKind: 'system',
          actorId: null,
          action: 'function.invoke.denied',
          contractId: body.contractId,
          outcome: 'denied',
          correlationId,
          details: { authMode: 'api-key', reason: 'invalid_key' },
        });
      }
      throw unauthenticated();
    }
    const { record, principal } = outcome.verified;
    if (record.appId !== fn.appId || !apiKeyAllowsFunction(record.scopes, fn.contractId)) {
      auditInvoke({
        actorKind: 'service',
        actorId: principal.id,
        action: 'function.invoke.denied',
        contractId: body.contractId,
        outcome: 'denied',
        correlationId,
        details: { authMode: 'api-key', reason: 'scope', keyId: record.id },
      });
      throw denied();
    }
    markKeyUsed(db, record.id);
    const scope = callerScopeSchema.parse({
      workspaceId: options.workspaceId,
      environmentId: options.environmentId,
      actor: { kind: 'service', id: principal.id },
      installationId: fn.installationId,
      depth: 0,
    });
    try {
      const output = await invokeWith(body, scope, correlationId, {});
      auditInvoke({
        actorKind: 'service',
        actorId: principal.id,
        action: 'function.invoke',
        contractId: body.contractId,
        outcome: 'success',
        correlationId,
        details: { authMode: 'api-key', keyId: record.id, version: body.version ?? null },
      });
      send(res, 200, { ok: true, data: { output, correlationId } });
      return true;
    } catch (err) {
      auditInvoke({
        actorKind: 'service',
        actorId: principal.id,
        action: 'function.invoke',
        contractId: body.contractId,
        outcome:
          err instanceof PlatformError && err.code === 'PERMISSION_DENIED' ? 'denied' : 'failure',
        correlationId,
        details: { authMode: 'api-key', keyId: record.id },
      });
      throw err;
    }
  }

  /**
   * `authMode: 'none'`: no session/CSRF/key. Default deny still applies: the installation must have an
   * approved `function/<id>` invoke grant, and the call is evaluated with installation grants only.
   */
  async function handleAnonymous(
    res: ServerResponse,
    body: z.infer<typeof invokeBody>,
    fn: NonNullable<ReturnType<typeof authModeOf>['fn']>,
  ): Promise<boolean> {
    if (body.as !== undefined) {
      throw new PlatformError('INVALID_REQUEST', '"as" is not valid for anonymous invocations');
    }
    const correlationId = newId('cor');
    if (!hasInvocationGrant(fn.permissionScope.approvedInstallationGrants, fn.contractId)) {
      auditInvoke({
        actorKind: 'system',
        actorId: null,
        action: 'function.invoke.anonymous',
        contractId: body.contractId,
        outcome: 'denied',
        correlationId,
        details: { authMode: 'none', reason: 'installation_grant' },
      });
      throw denied();
    }
    const scope = callerScopeSchema.parse({
      workspaceId: options.workspaceId,
      environmentId: options.environmentId,
      actor: { kind: 'system' },
      installationId: fn.installationId,
      depth: 0,
    });
    try {
      const output = await invokeWith(body, scope, correlationId, { anonymous: true });
      auditInvoke({
        actorKind: 'system',
        actorId: null,
        action: 'function.invoke.anonymous',
        contractId: body.contractId,
        outcome: 'success',
        correlationId,
        details: { authMode: 'none', version: body.version ?? null },
      });
      send(res, 200, { ok: true, data: { output, correlationId } });
      return true;
    } catch (err) {
      auditInvoke({
        actorKind: 'system',
        actorId: null,
        action: 'function.invoke.anonymous',
        contractId: body.contractId,
        outcome: 'failure',
        correlationId,
        details: { authMode: 'none', code: err instanceof PlatformError ? err.code : 'INTERNAL' },
      });
      throw err;
    }
  }

  async function handleAdmin(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    auth.requireAdmin(req);
    if (url.pathname === '/_admin/functions/logs' && req.method === 'GET') {
      const limitRaw = url.searchParams.get('limit');
      const limit =
        limitRaw !== null && /^\d+$/.test(limitRaw) ? Math.min(500, Number(limitRaw)) : 50;
      send(res, 200, { ok: true, data: { logs: invoker.recentLogs(limit) } });
      return true;
    }
    if (url.pathname === '/_admin/functions/invoke' && req.method === 'POST') {
      const body = parse(adminInvokeBody, await readJsonBody(req, MAX_BODY));
      const owner = listUsers(db).find((u) => u.roles.includes('owner'));
      if (!owner) throw new PlatformError('INTERNAL', 'Workspace has no owner');
      const targetId = body.as ?? owner.id;
      if (targetId !== owner.id && !testMode) {
        throw new PlatformError(
          'PERMISSION_DENIED',
          'Invoking as another user is only available in test mode',
        );
      }
      const user = getUser(db, targetId);
      if (!user || user.disabledAt !== null) {
        throw new PlatformError('NOT_FOUND', 'Unknown user');
      }
      policy.require(
        { userId: user.id, roles: user.roles },
        `function/${body.contractId}`,
        'invoke',
      );
      const correlationId = newId('cor');
      const scope = callerScopeSchema.parse({
        workspaceId: options.workspaceId,
        environmentId: options.environmentId,
        actor: { kind: 'user', id: user.id },
        depth: 0,
      });
      const output = await invoker.invokeFunction({
        caller: scope,
        contractId: body.contractId,
        ...(body.version !== undefined ? { version: body.version } : {}),
        input: body.input,
        ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
        ...(body.deadlineMs !== undefined ? { deadlineMs: body.deadlineMs } : {}),
        correlationId,
      });
      send(res, 200, { ok: true, data: { output, correlationId } });
      return true;
    }
    if (url.pathname.startsWith('/_admin/functions')) {
      throw new PlatformError('NOT_FOUND', 'Unknown admin function route');
    }
    return false;
  }

  return {
    async handle(req, res, url) {
      try {
        if (url.pathname === '/api/functions/invoke') {
          return await handleApi(req, res);
        }
        if (url.pathname.startsWith('/_admin/functions')) {
          return await handleAdmin(req, res, url);
        }
        return false;
      } catch (err) {
        const pe =
          err instanceof PlatformError ? err : new PlatformError('INTERNAL', 'Internal error');
        logger.log('warn', 'function.http', { code: pe.code, path: url.pathname });
        if (!res.headersSent) sendError(res, pe);
        return true;
      }
    },
  };
}
