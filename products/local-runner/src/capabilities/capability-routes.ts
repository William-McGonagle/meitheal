/**
 * Structured capability inspection, fixture listing, config forms, and authorized SSE (Phase 13).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { PlatformError } from '@meitheal/contracts';
import type { DatabaseSync } from 'node:sqlite';
import { createAppRegistry } from '@meitheal/adapter-sqlite';
import { send, sendError } from '../runtime/http-util.js';
import type { AuthRoutes } from '../auth/auth-routes.js';
import type { Logger } from '../runtime/logger.js';
import { inspectLocalCapabilities } from './capability-catalog.js';
import { configFormFields } from './config-validate.js';
import type { RealtimeHub } from './realtime-hub.js';

export interface CapabilityRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

export function createCapabilityRoutes(options: {
  db: DatabaseSync;
  auth: AuthRoutes;
  realtime: RealtimeHub;
  logger: Logger;
}): CapabilityRoutes {
  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname === '/_admin/capabilities' && req.method === 'GET') {
      options.auth.requireAdmin(req);
      send(res, 200, { ok: true, data: inspectLocalCapabilities() });
      return true;
    }

    if (url.pathname === '/_admin/capabilities/fixtures' && req.method === 'GET') {
      options.auth.requireAdmin(req);
      const inspection = inspectLocalCapabilities();
      send(res, 200, { ok: true, data: { fixtures: inspection.fixtures } });
      return true;
    }

    if (url.pathname === '/_admin/apps/config-form' && req.method === 'GET') {
      options.auth.requireAdmin(req);
      const appId = url.searchParams.get('appId') ?? '';
      if (!appId) {
        throw new PlatformError('INVALID_REQUEST', 'appId is required');
      }
      const reg = createAppRegistry(options.db);
      const active = reg.getActiveRelease();
      const pin = active?.apps.find((a) => a.appId === appId);
      if (!pin) {
        throw new PlatformError('NOT_FOUND', `App "${appId}" is not installed`);
      }
      const published = reg.getVersion(pin.appId, pin.version);
      const fields = configFormFields(published?.manifest.configuration ?? []);
      send(res, 200, {
        ok: true,
        data: {
          appId,
          version: pin.version,
          fields,
        },
      });
      return true;
    }

    if (url.pathname === '/api/realtime/sse' && req.method === 'GET') {
      const actor = options.auth.authenticate(req);
      if (!actor) {
        throw new PlatformError('UNAUTHENTICATED', 'Authentication required');
      }
      options.auth.requireOwnOrigin(req);
      const installationId = url.searchParams.get('installationId') ?? '';
      const channel = url.searchParams.get('channel') ?? '';
      if (!installationId || !channel) {
        throw new PlatformError('INVALID_REQUEST', 'installationId and channel are required');
      }
      const row = options.db
        .prepare(`SELECT id FROM installations WHERE id = ? AND status = 'active'`)
        .get(installationId) as { id: string } | undefined;
      if (!row) {
        throw new PlatformError('NOT_FOUND', 'Installation not found');
      }
      options.realtime.subscribe({
        req,
        res,
        installationId,
        channel,
        userId: actor.user.id,
      });
      options.logger.log('info', 'realtime.subscribe', {
        installationId,
        channel,
        userId: actor.user.id,
      });
      return true;
    }

    return false;
  }

  return {
    async handle(req, res, url) {
      try {
        return await route(req, res, url);
      } catch (error) {
        if (error instanceof PlatformError) {
          if (!res.headersSent) sendError(res, error);
          return true;
        }
        throw error;
      }
    },
  };
}
