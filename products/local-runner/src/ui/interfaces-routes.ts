/**
 * Interface / extension HTTP surfaces (Phase 11):
 * - Shell: GET/POST /api/interfaces/*
 * - Admin/CLI: /_admin/interfaces/*
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { PlatformError, jsonValueSchema } from '@meitheal/contracts';
import { verifyCsrf } from '@meitheal/adapter-sqlite';
import type { AuthRoutes } from '../auth/auth-routes.js';
import { parse, readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';
import type { InterfacesService } from './interfaces-service.js';

export interface InterfacesRoutesOptions {
  auth: AuthRoutes;
  interfaces: InterfacesService;
  logger: Logger;
}

export interface InterfacesRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

const MAX_BODY = 64 * 1024;

const toggleBody = z
  .object({
    appId: z.string().min(1).max(128),
    extensionId: z.string().min(1).max(128),
    contributionId: z.string().min(1).max(64),
    enabled: z.boolean(),
    order: z.number().int().min(-1000).max(1000).nullable().optional(),
    roles: z.array(z.string().min(1).max(32)).max(16).nullable().optional(),
  })
  .strict();

const selectBody = z
  .object({
    interfaceId: z.string().min(1).max(128),
    appId: z.string().min(1).max(128),
    viewId: z.string().min(1).max(128),
  })
  .strict();

const previewBody = z
  .object({
    interfaceId: z.string().min(1).max(128),
    context: z.record(z.string(), jsonValueSchema).optional(),
  })
  .strict();

export function createInterfacesRoutes(options: InterfacesRoutesOptions): InterfacesRoutes {
  const { auth, interfaces: svc, logger } = options;

  function actorOf(req: IncomingMessage) {
    const actor = auth.authenticate(req);
    if (!actor) throw new PlatformError('UNAUTHENTICATED', 'Authentication required');
    return { userId: actor.user.id, roles: actor.user.roles };
  }

  function requireCsrf(req: IncomingMessage): void {
    auth.requireOwnOrigin(req);
    const sessionToken = auth.sessionToken(req);
    if (!sessionToken) throw new PlatformError('UNAUTHENTICATED', 'Authentication required');
    const csrf = req.headers['x-csrf-token'];
    if (!verifyCsrf(sessionToken, typeof csrf === 'string' ? csrf : undefined)) {
      throw new PlatformError('PERMISSION_DENIED', 'Missing or invalid CSRF token');
    }
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith('/api/interfaces')) return false;
    const who = actorOf(req);

    if (req.method === 'GET' && url.pathname === '/api/interfaces') {
      send(res, 200, { ok: true, data: { interfaces: svc.listCatalog(who) } });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/interfaces/info') {
      const id = url.searchParams.get('id');
      if (!id) throw new PlatformError('VALIDATION_FAILED', 'id is required');
      send(res, 200, { ok: true, data: svc.inspect(who, id) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/interfaces/contribution') {
      requireCsrf(req);
      const body = parse(toggleBody, await readJsonBody(req, MAX_BODY));
      const status = svc.setContributionEnabled(who, {
        appId: body.appId,
        extensionId: body.extensionId,
        contributionId: body.contributionId,
        enabled: body.enabled,
        ...(body.order !== undefined ? { order: body.order } : {}),
        ...(body.roles !== undefined ? { roles: body.roles } : {}),
      });
      send(res, 200, { ok: true, data: { contribution: status ?? null } });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/interfaces/select') {
      requireCsrf(req);
      const body = parse(selectBody, await readJsonBody(req, MAX_BODY));
      const selected = svc.selectImplementation(who, body);
      send(res, 200, { ok: true, data: { selected } });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/interfaces/preview') {
      requireCsrf(req);
      const body = parse(previewBody, await readJsonBody(req, MAX_BODY));
      const preview = await svc.preview(who, {
        interfaceId: body.interfaceId,
        ...(body.context !== undefined ? { context: body.context } : {}),
      });
      send(res, 200, { ok: true, data: preview });
      return true;
    }

    res.setHeader('allow', 'GET, POST');
    throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
  }

  async function handleAdmin(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (!url.pathname.startsWith('/_admin/interfaces')) return false;
    auth.requireAdmin(req);
    const adminActor = { userId: 'admin', roles: ['owner'] as const };

    if (req.method === 'GET' && url.pathname === '/_admin/interfaces') {
      send(res, 200, { ok: true, data: { interfaces: svc.listCatalogTrusted() } });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/_admin/interfaces/info') {
      const id = url.searchParams.get('id');
      if (!id) throw new PlatformError('VALIDATION_FAILED', 'id is required');
      send(res, 200, { ok: true, data: svc.inspectTrusted(id) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/_admin/interfaces/contribution') {
      const body = parse(toggleBody, await readJsonBody(req, MAX_BODY));
      const status = svc.setContributionEnabled(
        adminActor,
        {
          appId: body.appId,
          extensionId: body.extensionId,
          contributionId: body.contributionId,
          enabled: body.enabled,
          ...(body.order !== undefined ? { order: body.order } : {}),
          ...(body.roles !== undefined ? { roles: body.roles } : {}),
        },
        { trustedAdmin: true },
      );
      send(res, 200, { ok: true, data: { contribution: status ?? null } });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/_admin/interfaces/select') {
      const body = parse(selectBody, await readJsonBody(req, MAX_BODY));
      const selected = svc.selectImplementation(adminActor, body, { trustedAdmin: true });
      send(res, 200, { ok: true, data: { selected } });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/_admin/interfaces/preview') {
      const body = parse(previewBody, await readJsonBody(req, MAX_BODY));
      const preview = await svc.preview(
        adminActor,
        {
          interfaceId: body.interfaceId,
          ...(body.context !== undefined ? { context: body.context } : {}),
        },
        { trustedAdmin: true },
      );
      send(res, 200, { ok: true, data: preview });
      return true;
    }
    res.setHeader('allow', 'GET, POST');
    throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
  }

  return {
    async handle(req, res, url) {
      try {
        if (url.pathname.startsWith('/api/interfaces')) {
          return await handleApi(req, res, url);
        }
        if (url.pathname.startsWith('/_admin/interfaces')) {
          return await handleAdmin(req, res, url);
        }
        return false;
      } catch (err) {
        if (err instanceof PlatformError) {
          sendError(res, err);
          return true;
        }
        logger.log('error', 'interfaces.route.failed', {
          path: url.pathname,
          message: err instanceof Error ? err.message : 'unknown',
        });
        sendError(res, new PlatformError('INTERNAL', 'Interface route failed'));
        return true;
      }
    },
  };
}
