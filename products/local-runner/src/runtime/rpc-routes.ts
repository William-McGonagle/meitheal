import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  PlatformError,
  TRANSPORT_OPERATIONS,
  FunctionId,
  callerScopeSchema,
  fail,
  type CallerScope,
  type EnvironmentId,
  type TransportOperation,
  type WireResult,
  type WorkspaceId,
} from '@meitheal/contracts';
import type { ProtocolHandler } from '@meitheal/core';
import { getUser, listUsers, verifyCsrf } from '@meitheal/adapter-sqlite';
import type { AuthRoutes } from '../auth/auth-routes.js';
import { errorBody, parse, readJsonBody, send, statusFor } from './http-util.js';
import {
  DEFAULT_TOKEN_TTL_MS,
  MAX_TOKEN_TTL_MS,
  issueInvocationToken,
  targetAllowed,
  verifyInvocationToken,
} from './invocation-tokens.js';
import type { Logger } from './logger.js';
import type { PolicyService } from '../auth/policy-service.js';

export const MAX_RPC_BODY_BYTES = 256 * 1024;
export const MAX_IN_FLIGHT_INVOCATIONS = 64;

export interface RpcRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  policy: PolicyService;
  handler: ProtocolHandler;
  workspaceId: WorkspaceId;
  environmentId: EnvironmentId;
  tokenKey: Buffer;
  logger: Logger;
  maxInFlight?: number;
}

export interface RpcRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

interface Caller {
  scope: CallerScope;
  allow: readonly string[] | undefined;
  via: 'token' | 'session';
}

const issueBody = z
  .object({
    as: z.string().min(1).max(100).optional(),
    ttlSeconds: z
      .number()
      .int()
      .min(1)
      .max(MAX_TOKEN_TTL_MS / 1000)
      .optional(),
    allow: z.array(z.string().min(1).max(200)).min(1).max(64).optional(),
  })
  .strict();
const revokeBody = z.object({ jti: z.string().min(8).max(64) }).strict();

const isOperation = (op: string): op is TransportOperation =>
  (TRANSPORT_OPERATIONS as readonly string[]).includes(op);

export function createRpcRoutes(options: RpcRoutesOptions): RpcRoutes {
  const { db, auth, handler, logger } = options;
  const revoked = new Set<string>(); // valid because tokens die with the runner (per-run key)
  let inFlight = 0;
  const maxInFlight = options.maxInFlight ?? MAX_IN_FLIGHT_INVOCATIONS;

  const scopeFor = (userId: string): CallerScope =>
    callerScopeSchema.parse({
      workspaceId: options.workspaceId,
      environmentId: options.environmentId,
      actor: { kind: 'user', id: userId },
      depth: 0,
    });

  /** Derive the caller from the credential. Never from the request body. */
  function resolveCaller(req: IncomingMessage): Caller {
    const authorization = req.headers.authorization;
    if (authorization !== undefined) {
      const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
      const claims = verifyInvocationToken(options.tokenKey, token);
      if (!claims || revoked.has(claims.jti)) {
        throw new PlatformError('UNAUTHENTICATED', 'Invalid, expired or revoked invocation token');
      }
      if (claims.scope.workspaceId !== options.workspaceId) {
        throw new PlatformError('UNAUTHENTICATED', 'Token was issued for a different workspace');
      }
      if (claims.scope.actor.kind === 'user') {
        const user = getUser(db, claims.scope.actor.id);
        if (!user || user.disabledAt !== null) {
          throw new PlatformError('UNAUTHENTICATED', 'The token holder is no longer active');
        }
      }
      return { scope: claims.scope, allow: claims.allow, via: 'token' };
    }
    // Browser session: cookie + same-origin + CSRF, because cookies are sent ambiently.
    const actor = auth.authenticate(req);
    const sessionToken = auth.sessionToken(req);
    if (!actor || !sessionToken)
      throw new PlatformError('UNAUTHENTICATED', 'Authentication required');
    auth.requireOwnOrigin(req);
    const csrf = req.headers['x-csrf-token'];
    if (!verifyCsrf(sessionToken, typeof csrf === 'string' ? csrf : undefined)) {
      throw new PlatformError('PERMISSION_DENIED', 'Missing or invalid CSRF token');
    }
    return { scope: scopeFor(actor.user.id), allow: undefined, via: 'session' };
  }

  function audit(
    caller: Caller,
    action: string,
    resource: string,
    outcome: 'success' | 'denied' | 'failure',
    correlationId: string | undefined,
    details: Record<string, unknown>,
  ): void {
    const actor = caller.scope.actor;
    db.prepare(
      `INSERT INTO audit_records (at, actor_kind, actor_id, action, resource, outcome, correlation_id, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      new Date().toISOString(),
      actor.kind === 'system' ? 'system' : actor.kind,
      actor.kind === 'system' ? null : actor.id,
      action,
      resource.slice(0, 256),
      outcome,
      correlationId ?? null,
      JSON.stringify({ via: caller.via, ...details }), // never the input or output payloads
    );
  }

  const respond = (res: ServerResponse, result: WireResult<unknown>): void => {
    send(res, result.ok ? 200 : statusFor(result.error.code), result);
  };

  async function rpc(
    req: IncomingMessage,
    res: ServerResponse,
    operation: TransportOperation,
  ): Promise<void> {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return respond(res, fail(new PlatformError('INVALID_REQUEST', 'Method not allowed')));
    }
    // Any browser-originated request must come from our own origin (cross-site pages are refused outright).
    const origin = req.headers.origin;
    if (origin !== undefined && !auth.isOwnOrigin(origin)) {
      return respond(
        res,
        fail(new PlatformError('PERMISSION_DENIED', 'Request origin is not allowed')),
      );
    }
    let body: unknown;
    try {
      body = await readJsonBody(req, MAX_RPC_BODY_BYTES);
    } catch (error) {
      return respond(res, fail(error));
    }

    if (operation === 'handshake') return respond(res, await handler.handshake(body));

    if (operation === 'capabilities') {
      let scope: CallerScope | undefined;
      if (req.headers.authorization !== undefined || auth.authenticate(req)) {
        try {
          scope = resolveCaller(req).scope;
        } catch (error) {
          return respond(res, fail(error));
        }
      }
      return respond(res, await handler.capabilities(scope ? { scope } : undefined));
    }

    // invoke
    let caller: Caller;
    try {
      caller = resolveCaller(req);
    } catch (error) {
      logger.log('warn', 'rpc.denied', { operation, code: (error as PlatformError).code });
      return respond(res, fail(error));
    }
    const target = (body as { target?: { id?: unknown } } | null)?.target?.id;
    const targetId = typeof target === 'string' ? target : '(invalid)';
    if (typeof target === 'string' && !targetAllowed(caller.allow, target)) {
      audit(caller, 'rpc.invoke', targetId, 'denied', undefined, { reason: 'token-scope' });
      return respond(
        res,
        fail(new PlatformError('PERMISSION_DENIED', 'This token may not invoke that function')),
      );
    }
    if (typeof target === 'string' && FunctionId.safeParse(target).success) {
      const actor = caller.scope.actor;
      const roles = actor.kind === 'user' ? (getUser(db, actor.id)?.roles ?? []) : [];
      const decision = options.policy.decideScope(
        caller.scope,
        roles,
        `function/${target}`,
        'invoke',
      );
      if (!decision.allow) {
        audit(caller, 'rpc.invoke', targetId, 'denied', undefined, { reason: 'policy' });
        return respond(
          res,
          fail(
            new PlatformError(
              'PERMISSION_DENIED',
              'You do not have permission to invoke that function',
            ),
          ),
        );
      }
    }
    if (inFlight >= maxInFlight) {
      return respond(
        res,
        fail(
          new PlatformError('RESOURCE_EXHAUSTED', 'Too many concurrent invocations', {
            retryable: true,
          }),
        ),
      );
    }
    inFlight += 1;
    const started = Date.now();
    try {
      const result = await handler.invoke(body, { scope: caller.scope });
      const correlationId = result.ok ? result.value.correlationId : result.error.correlationId;
      audit(
        caller,
        'rpc.invoke',
        targetId,
        result.ok ? 'success' : result.error.code === 'PERMISSION_DENIED' ? 'denied' : 'failure',
        correlationId,
        { durationMs: Date.now() - started, ...(result.ok ? {} : { code: result.error.code }) },
      );
      respond(res, result);
    } finally {
      inFlight -= 1;
    }
  }

  async function admin(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    if (pathname !== '/_admin/tokens' && pathname !== '/_admin/tokens/revoke') return false;
    auth.requireAdmin(req);
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
    }
    if (pathname === '/_admin/tokens/revoke') {
      const { jti } = parse(revokeBody, await readJsonBody(req));
      revoked.add(jti);
      logger.log('info', 'token.revoked', { jti });
      send(res, 200, { ok: true, data: { jti } });
      return true;
    }
    const body = parse(issueBody, await readJsonBody(req));
    const owner = listUsers(db).find((u) => u.roles.includes('owner'));
    if (!owner) throw new PlatformError('INTERNAL', 'Workspace has no owner');
    const userId = body.as ?? owner.id;
    if (userId !== owner.id && !auth.testMode) {
      throw new PlatformError('PERMISSION_DENIED', 'Issuing tokens for another user is test-only');
    }
    const user = getUser(db, userId);
    if (!user || user.disabledAt !== null)
      throw new PlatformError('NOT_FOUND', 'Unknown or disabled user');
    let issued;
    try {
      issued = issueInvocationToken(options.tokenKey, {
        scope: scopeFor(userId),
        allow: body.allow,
        ttlMs: (body.ttlSeconds ?? DEFAULT_TOKEN_TTL_MS / 1000) * 1000,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          'allow entries must be function IDs or "prefix.*"',
        );
      }
      throw error;
    }
    logger.log('info', 'token.issued', {
      jti: issued.claims.jti,
      userId,
      expiresAt: new Date(issued.claims.exp).toISOString(),
    });
    send(res, 200, {
      ok: true,
      data: {
        token: issued.token,
        jti: issued.claims.jti,
        expiresAt: new Date(issued.claims.exp).toISOString(),
        scope: issued.claims.scope,
        allow: issued.claims.allow ?? null,
      },
    });
    return true;
  }

  return {
    async handle(req, res, url) {
      const { pathname } = url;
      try {
        if (pathname.startsWith('/_admin/')) return await admin(req, res, pathname);
        if (!pathname.startsWith('/rpc/')) return false;
        const op = pathname.slice('/rpc/'.length);
        if (!isOperation(op)) return false;
        await rpc(req, res, op);
        return true;
      } catch (error) {
        if (res.headersSent) return true;
        if (error instanceof PlatformError) {
          send(res, statusFor(error.code), errorBody(error.code, error.message));
          return true;
        }
        logger.log('error', 'http.unhandled', { message: (error as Error).message });
        send(res, 500, errorBody('INTERNAL', 'Internal error'));
        return true;
      }
    },
  };
}
