/**
 * Browser UI transport (Phase 10.05):
 *   GET  /api/ui/views
 *   POST /api/ui/mount | /api/ui/action | /api/ui/unmount
 * Auth: cookie + own Origin + x-csrf-token (same as POST /api/data/query).
 *
 * Admin (CLI):
 *   GET  /_admin/ui/views
 *   POST /_admin/ui/render
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { PlatformError, CorrelationId, jsonValueSchema } from '@meitheal/contracts';
import { getUser, listUsers, verifyCsrf } from '@meitheal/adapter-sqlite';
import type { AuthRoutes } from '../auth/auth-routes.js';
import { parse, readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';
import type { UiService } from './ui-service.js';

export interface UiRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  ui: UiService;
  logger: Logger;
  testMode: boolean;
}

export interface UiRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

const MAX_BODY = 256 * 1024;

const mountBody = z
  .object({
    appId: z.string().min(1).max(128),
    viewId: z.string().min(1).max(128),
    route: z.string().min(1).max(2048).optional(),
    params: jsonValueSchema.optional(),
  })
  .strict();

const actionBody = z
  .object({
    sessionId: z.string().min(1).max(128),
    correlationId: CorrelationId,
    sequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    event: z.unknown(),
  })
  .strict();

const unmountBody = z
  .object({
    sessionId: z.string().min(1).max(128),
  })
  .strict();

const adminRenderBody = z
  .object({
    appId: z.string().min(1).max(128),
    viewId: z.string().min(1).max(128),
    route: z.string().min(1).max(2048).optional(),
    params: jsonValueSchema.optional(),
    as: z.string().min(1).max(100).optional(),
  })
  .strict();

export function createUiRoutes(options: UiRoutesOptions): UiRoutes {
  const { auth, ui, logger, db, testMode } = options;

  function requireBrowserActor(req: IncomingMessage): {
    userId: string;
    roles: readonly string[];
  } {
    const actor = auth.authenticate(req);
    const sessionToken = auth.sessionToken(req);
    if (!actor || !sessionToken) {
      throw new PlatformError('UNAUTHENTICATED', 'Authentication required');
    }
    // Same-origin GETs often omit Origin; match shell-routes: reject foreign Origin when
    // present, but do not require the header. Mutating POSTs still send Origin from fetch.
    if (req.headers.origin !== undefined) {
      auth.requireOwnOrigin(req);
    }
    const csrf = req.headers['x-csrf-token'];
    if (!verifyCsrf(sessionToken, typeof csrf === 'string' ? csrf : undefined)) {
      throw new PlatformError('PERMISSION_DENIED', 'Missing or invalid CSRF token');
    }
    return { userId: actor.user.id, roles: actor.user.roles };
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname === '/api/ui/views') {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
      }
      const actor = requireBrowserActor(req);
      const views = ui.listViews(actor);
      send(res, 200, { ok: true, data: { views } });
      return true;
    }

    if (url.pathname === '/api/ui/mount') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
      }
      const actor = requireBrowserActor(req);
      const body = parse(mountBody, await readJsonBody(req, MAX_BODY));
      const result = await ui.mount(actor, {
        appId: body.appId,
        viewId: body.viewId,
        ...(body.route !== undefined ? { route: body.route } : {}),
        ...(body.params !== undefined ? { params: body.params } : {}),
      });
      send(res, 200, { ok: true, data: result });
      return true;
    }

    if (url.pathname === '/api/ui/action') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
      }
      const actor = requireBrowserActor(req);
      const body = parse(actionBody, await readJsonBody(req, MAX_BODY));
      const result = await ui.action(actor, body);
      send(res, 200, { ok: true, data: result });
      return true;
    }

    if (url.pathname === '/api/ui/unmount') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
      }
      const actor = requireBrowserActor(req);
      const body = parse(unmountBody, await readJsonBody(req, MAX_BODY));
      await ui.unmount(actor, body.sessionId);
      send(res, 200, { ok: true, data: { unmounted: true } });
      return true;
    }

    return false;
  }

  async function handleAdmin(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    auth.requireAdmin(req);

    if (url.pathname === '/_admin/ui/views' && req.method === 'GET') {
      const owner = listUsers(db).find((u) => u.roles.includes('owner'));
      if (!owner) throw new PlatformError('INTERNAL', 'Workspace has no owner');
      const as = url.searchParams.get('as');
      const targetId = as ?? owner.id;
      if (as !== null && as !== owner.id && !testMode) {
        throw new PlatformError(
          'PERMISSION_DENIED',
          'Listing views as another user is only available in test mode',
        );
      }
      const user = getUser(db, targetId);
      if (!user || user.disabledAt !== null) {
        throw new PlatformError('NOT_FOUND', 'Unknown user');
      }
      const views = ui.listViews({ userId: user.id, roles: user.roles });
      send(res, 200, { ok: true, data: { views } });
      return true;
    }

    if (url.pathname === '/_admin/ui/render' && req.method === 'POST') {
      const body = parse(adminRenderBody, await readJsonBody(req, MAX_BODY));
      const owner = listUsers(db).find((u) => u.roles.includes('owner'));
      if (!owner) throw new PlatformError('INTERNAL', 'Workspace has no owner');
      const targetId = body.as ?? owner.id;
      if (targetId !== owner.id && !testMode) {
        throw new PlatformError(
          'PERMISSION_DENIED',
          'Rendering as another user is only available in test mode',
        );
      }
      const user = getUser(db, targetId);
      if (!user || user.disabledAt !== null) {
        throw new PlatformError('NOT_FOUND', 'Unknown user');
      }
      const mounted = await ui.mount(
        { userId: user.id, roles: user.roles },
        {
          appId: body.appId,
          viewId: body.viewId,
          ...(body.route !== undefined ? { route: body.route } : {}),
          ...(body.params !== undefined ? { params: body.params } : {}),
        },
      );
      // Best-effort unmount after CLI snapshot
      try {
        await ui.unmount({ userId: user.id, roles: user.roles }, mounted.sessionId);
      } catch {
        /* ignore */
      }
      send(res, 200, {
        ok: true,
        data: {
          protocolVersion: mounted.protocolVersion,
          sequence: mounted.sequence,
          tree: mounted.tree,
        },
      });
      return true;
    }

    return false;
  }

  return {
    async handle(req, res, url) {
      if (!url.pathname.startsWith('/api/ui') && !url.pathname.startsWith('/_admin/ui')) {
        return false;
      }
      try {
        if (url.pathname.startsWith('/_admin/ui')) {
          return await handleAdmin(req, res, url);
        }
        return await handleApi(req, res, url);
      } catch (error) {
        if (res.headersSent) return true;
        if (error instanceof PlatformError) {
          sendError(res, error);
          return true;
        }
        logger.log('error', 'http.unhandled', { message: (error as Error).message });
        sendError(res, new PlatformError('INTERNAL', 'Internal error'));
        return true;
      }
    },
  };
}
