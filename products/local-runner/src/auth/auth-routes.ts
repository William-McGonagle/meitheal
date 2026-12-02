import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { PlatformError } from '@meitheal/contracts';
import {
  authenticateSession,
  createGrant,
  createPersona,
  csrfTokenFor,
  disableUser,
  getUser,
  issueExchangeCode,
  listGrants,
  listUsers,
  redeemExchangeCode,
  revokeGrant,
  revokeSession,
  verifyCsrf,
  SESSION_ABSOLUTE_TTL_MS,
  type Clock,
  type SessionActor,
} from '@meitheal/adapter-sqlite';
import type { Logger } from '../runtime/logger.js';
import { parse, parseCookies, readJsonBody, send, sendError } from '../runtime/http-util.js';

/**
 * Local identity routes.
 *
 *  - `/_admin/*`   Used by the local CLI only. Requires the per-run admin key (a 0600 file in `.platform/run/`
 *                  that exists only while the runner is up). Browser-originated requests (any `Origin`
 *                  header) are refused outright.
 *  - `/auth/*`     Used by the browser shell. The exchange code arrives in a POST body from our own origin
 *                  (never in a URL the server sees), and the session lives in an HttpOnly, SameSite=Strict
 *                  cookie. Mutating requests also need the CSRF header and a matching Origin.
 */

export interface AuthRoutesOptions {
  db: DatabaseSync;
  adminKey: string;
  /**
   * Default public UI port (used for exchange URLs when `ui` is omitted).
   * Typically the **apps** UI port.
   */
  port: () => number;
  /**
   * All browser-facing UI ports (apps UI + control UI). Cookie names and Origin checks
   * are derived per-request from the Host header among this set.
   */
  publicPorts?: () => readonly number[];
  /** Programmatic only (never reachable from the CLI): lets admin callers mint sessions for any local user. */
  testMode: boolean;
  logger: Logger;
  clock?: Clock;
  absoluteTtlMs?: number;
  idleTtlMs?: number;
}

export interface AuthRoutes {
  /** Returns true when the request was handled (a response has been, or will be, sent). */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  /** Resolve the session actor for a request (cookie only). Used by later RPC routes. */
  authenticate(req: IncomingMessage): SessionActor | undefined;
  /** The raw session token from the cookie (needed to verify the derived CSRF token). */
  sessionToken(req: IncomingMessage): string | undefined;
  /** Throws unless the request carries the per-run admin key and no browser Origin. */
  requireAdmin(req: IncomingMessage): void;
  /** Throws unless the Origin header is one of this runner's own loopback origins. */
  requireOwnOrigin(req: IncomingMessage): void;
  isOwnOrigin(origin: string | undefined): boolean;
  /** Whether admin callers may act as users other than the owner (test mode only). */
  readonly testMode: boolean;
  readonly cookieName: string;
}

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

const exchangeBody = z.object({ code: z.string().min(1).max(200) }).strict();
const adminExchangeBody = z
  .object({
    as: z.string().min(1).max(100).optional(),
    /** Which public UI the sign-in URL should open (`apps` default, or `control`). */
    ui: z.enum(['apps', 'control']).optional(),
  })
  .strict();

function hostPort(req: IncomingMessage): number | undefined {
  const host = req.headers.host;
  if (typeof host !== 'string' || host.length === 0) return undefined;
  const m = /:(\d+)$/.exec(host);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}
const adminCreateUserBody = z
  .object({
    displayName: z.string().min(1).max(200),
    role: z.enum(['developer', 'member', 'viewer']),
  })
  .strict();
const adminGrantBody = z
  .object({
    subjectKind: z.enum(['role', 'user', 'installation', 'service']),
    subjectId: z.string().min(1).max(128),
    resource: z.string().min(1).max(258),
    operations: z.array(z.string().min(1).max(16)).min(1).max(6),
    fields: z.array(z.string().min(1).max(64)).min(1).max(512).nullable().optional(),
    rowPredicate: z.unknown().optional(),
  })
  .strict();
const adminRevokeGrantBody = z.object({ grantId: z.string().min(1).max(128) }).strict();
const adminDisableBody = z.object({ userId: z.string().min(1).max(100) }).strict();

export function createAuthRoutes(options: AuthRoutesOptions): AuthRoutes {
  const { db, logger } = options;
  const adminDigest = digest(options.adminKey);
  const clock = options.clock;

  const allPublicPorts = (): number[] => {
    const fromOpt = options.publicPorts?.() ?? [];
    const primary = options.port();
    return [...new Set([primary, ...fromOpt].filter((p) => p > 0))];
  };

  const cookieNameFor = (port: number) => `platform_session_${port}`;
  /** Primary cookie name (apps UI) — kept for callers that read AuthRoutes.cookieName. */
  const cookieName = cookieNameFor(options.port());

  const ownOrigins = (): Set<string> => {
    const origins = new Set<string>();
    for (const p of allPublicPorts()) {
      origins.add(`http://127.0.0.1:${p}`);
      origins.add(`http://localhost:${p}`);
    }
    return origins;
  };

  const requireOwnOrigin = (req: IncomingMessage): void => {
    const origin = req.headers.origin;
    if (origin === undefined || !ownOrigins().has(origin.toLowerCase())) {
      throw new PlatformError('PERMISSION_DENIED', 'Request origin is not allowed');
    }
  };

  const requireAdmin = (req: IncomingMessage): void => {
    if (req.headers.origin !== undefined) {
      throw new PlatformError('PERMISSION_DENIED', 'Admin endpoints are not available to browsers');
    }
    const header = req.headers.authorization;
    const given = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (given === undefined || !timingSafeEqual(digest(given), adminDigest)) {
      throw new PlatformError('UNAUTHENTICATED', 'Missing or invalid admin credential');
    }
  };

  const sessionTokenOf = (req: IncomingMessage): string | undefined => {
    const cookies = parseCookies(req.headers.cookie);
    const preferred = hostPort(req);
    if (preferred !== undefined) {
      const hit = cookies.get(cookieNameFor(preferred));
      if (hit) return hit;
    }
    for (const p of allPublicPorts()) {
      const hit = cookies.get(cookieNameFor(p));
      if (hit) return hit;
    }
    return undefined;
  };

  const authenticate = (req: IncomingMessage): SessionActor | undefined =>
    authenticateSession(db, sessionTokenOf(req), {
      ...(clock ? { clock } : {}),
      ...(options.idleTtlMs !== undefined ? { idleTtlMs: options.idleTtlMs } : {}),
    });

  const cookieForReq = (req: IncomingMessage, value: string, maxAgeSeconds: number): string => {
    const p = hostPort(req) ?? options.port();
    return `${cookieNameFor(p)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
  };

  const publicUser = (u: { id: string; displayName: string; roles: string[] }) => ({
    id: u.id,
    displayName: u.displayName,
    roles: u.roles,
  });

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const { pathname } = url;
    const method = req.method ?? 'GET';
    const only = (allowed: string): boolean => {
      if (method === allowed) return true;
      res.setHeader('allow', allowed);
      throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
    };

    // ---- CLI admin channel ----
    if (pathname.startsWith('/_admin/')) {
      requireAdmin(req);
      if (pathname === '/_admin/exchange' && only('POST')) {
        const body = parse(adminExchangeBody, await readJsonBody(req));
        const owner = listUsers(db).find((u) => u.roles.includes('owner'));
        if (!owner) throw new PlatformError('INTERNAL', 'Workspace has no owner');
        const target = body.as ?? owner.id;
        if (target !== owner.id && !options.testMode) {
          throw new PlatformError(
            'PERMISSION_DENIED',
            'Signing in as another user is only available in test mode',
          );
        }
        if (!getUser(db, target)) throw new PlatformError('NOT_FOUND', 'Unknown user');
        const issued = issueExchangeCode(db, { userId: target, ...(clock ? { clock } : {}) });
        logger.log('info', 'auth.exchange.issued', { userId: target });
        const ports = allPublicPorts();
        // `apps` = default public port(); `control` = the other public UI when two are bound.
        const uiPort =
          body.ui === 'control'
            ? (ports.find((p) => p !== options.port()) ?? options.port())
            : options.port();
        send(res, 200, {
          ok: true,
          data: {
            code: issued.code,
            expiresAt: issued.expiresAt,
            // The code travels in the URL fragment: browsers never send it to servers or in Referer.
            url: `http://127.0.0.1:${uiPort}/#exchange=${issued.code}`,
            userId: target,
            ui: body.ui ?? 'apps',
          },
        });
        return true;
      }
      if (pathname === '/_admin/users' && method === 'GET') {
        send(res, 200, { ok: true, data: { users: listUsers(db) } });
        return true;
      }
      if (pathname === '/_admin/users' && only('POST')) {
        const body = parse(adminCreateUserBody, await readJsonBody(req));
        const user = createPersona(db, { ...body, ...(clock ? { clock } : {}) });
        logger.log('info', 'identity.persona.created', { userId: user.id, role: body.role });
        send(res, 201, { ok: true, data: { user } });
        return true;
      }
      if (pathname === '/_admin/users/disable' && only('POST')) {
        const body = parse(adminDisableBody, await readJsonBody(req));
        disableUser(db, body.userId, clock);
        logger.log('info', 'identity.user.disabled', { userId: body.userId });
        send(res, 200, { ok: true, data: { userId: body.userId } });
        return true;
      }
      if (pathname === '/_admin/grants' && method === 'GET') {
        send(res, 200, { ok: true, data: { grants: listGrants(db) } });
        return true;
      }
      if (pathname === '/_admin/grants' && only('POST')) {
        const body = parse(adminGrantBody, await readJsonBody(req));
        const owner = listUsers(db).find((u) => u.roles.includes('owner'));
        const grant = createGrant(db, {
          ...body,
          createdBy: owner?.id ?? 'admin',
          ...(clock ? { clock } : {}),
        });
        logger.log('info', 'policy.grant.created', {
          grantId: grant.id,
          resource: grant.resource,
          subject: `${grant.subject.kind}:${grant.subject.id}`,
        });
        send(res, 201, { ok: true, data: { grant } });
        return true;
      }
      if (pathname === '/_admin/grants/revoke' && only('POST')) {
        const body = parse(adminRevokeGrantBody, await readJsonBody(req));
        revokeGrant(db, body.grantId, clock);
        logger.log('info', 'policy.grant.revoked', { grantId: body.grantId });
        send(res, 200, { ok: true, data: { grantId: body.grantId } });
        return true;
      }
      return false;
    }

    // ---- Browser auth ----
    if (pathname === '/auth/exchange' && only('POST')) {
      requireOwnOrigin(req);
      const { code } = parse(exchangeBody, await readJsonBody(req));
      let session;
      try {
        session = redeemExchangeCode(db, code, {
          ...(clock ? { clock } : {}),
          ...(options.absoluteTtlMs !== undefined ? { absoluteTtlMs: options.absoluteTtlMs } : {}),
        });
      } catch (error) {
        logger.log('warn', 'auth.exchange.failed', {});
        throw error;
      }
      logger.log('info', 'auth.session.created', { userId: session.user.id });
      const maxAge = Math.floor((options.absoluteTtlMs ?? SESSION_ABSOLUTE_TTL_MS) / 1000);
      send(
        res,
        200,
        {
          ok: true,
          data: {
            user: publicUser(session.user),
            csrfToken: session.csrfToken,
            expiresAt: session.expiresAt,
          },
        },
        { 'set-cookie': cookieForReq(req, session.sessionToken, maxAge) },
      );
      return true;
    }
    if (pathname === '/auth/session' && only('GET')) {
      const token = sessionTokenOf(req);
      const actor = authenticate(req);
      if (!actor || !token) {
        throw new PlatformError('UNAUTHENTICATED', 'No valid session');
      }
      send(res, 200, {
        ok: true,
        data: { user: publicUser(actor.user), csrfToken: csrfTokenFor(token) },
      });
      return true;
    }
    if (pathname === '/auth/logout' && only('POST')) {
      requireOwnOrigin(req);
      const token = sessionTokenOf(req);
      const actor = authenticate(req);
      if (!actor || !token) throw new PlatformError('UNAUTHENTICATED', 'No valid session');
      const csrf = req.headers['x-csrf-token'];
      if (!verifyCsrf(token, typeof csrf === 'string' ? csrf : undefined)) {
        throw new PlatformError('PERMISSION_DENIED', 'Missing or invalid CSRF token');
      }
      revokeSession(db, actor.sessionId, clock);
      logger.log('info', 'auth.session.revoked', { userId: actor.user.id });
      send(res, 200, { ok: true, data: {} }, { 'set-cookie': cookieForReq(req, '', 0) });
      return true;
    }
    return false;
  }

  return {
    cookieName,
    authenticate,
    sessionToken: sessionTokenOf,
    requireAdmin,
    requireOwnOrigin,
    isOwnOrigin: (origin) => origin !== undefined && ownOrigins().has(origin.toLowerCase()),
    testMode: options.testMode,
    async handle(req, res, url) {
      try {
        return await route(req, res, url);
      } catch (error) {
        if (error instanceof PlatformError) {
          if (!res.headersSent) sendError(res, error);
          return true;
        }
        logger.log('error', 'http.unhandled', { message: (error as Error).message });
        if (!res.headersSent) {
          sendError(res, new PlatformError('INTERNAL', 'Internal error'));
        }
        return true;
      }
    },
  };
}
