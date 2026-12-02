/**
 * CLI admin channel for control-plane API keys (`/_admin/api-keys`). Requires the per-run admin key
 * (owner-equivalent local CLI), never a browser session. The secret is returned exactly once on create.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { PlatformError } from '@meitheal/contracts';
import {
  createApiKey,
  getApiKey,
  listApiKeys,
  listUsers,
  revokeApiKey,
  type AppRegistry,
} from '@meitheal/adapter-sqlite';
import type { AuthRoutes } from './auth-routes.js';
import { parse, readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';

export interface ApiKeyRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  registry: AppRegistry;
  logger: Logger;
}

export interface ApiKeyRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

const idList = z.array(z.string().min(1).max(130)).max(64);
const createBody = z
  .object({
    appId: z.string().min(1).max(128),
    name: z.string().min(1).max(100),
    scopes: z.object({ routes: idList.optional(), functions: idList.optional() }).strict(),
    expiresAt: z.string().min(1).max(40).optional(),
  })
  .strict();
const revokeBody = z.object({ keyId: z.string().min(1).max(128) }).strict();

export function createApiKeyRoutes(options: ApiKeyRoutesOptions): ApiKeyRoutes {
  const { db, auth, registry, logger } = options;

  const auditAdmin = (
    action: string,
    actorId: string,
    resource: string,
    details: unknown,
  ): void => {
    db.prepare(
      `INSERT INTO audit_records (at, actor_kind, actor_id, action, resource, outcome, details_json)
       VALUES (?, 'user', ?, ?, ?, 'success', ?)`,
    ).run(
      new Date().toISOString(),
      actorId,
      action,
      resource.slice(0, 256),
      JSON.stringify(details),
    );
  };

  /** The installed (non-uninstalled) version for an app, if any. */
  function installedVersion(appId: string): string | undefined {
    const row = db
      .prepare(`SELECT version FROM installations WHERE app_id = ? AND status <> 'uninstalled'`)
      .get(appId) as { version: string } | undefined;
    return row?.version;
  }

  /** Reject scope entries the installed manifest does not declare (typos would otherwise silently deny). */
  function validateScopes(
    appId: string,
    scopes: { routes?: string[] | undefined; functions?: string[] | undefined },
  ): void {
    const version = installedVersion(appId);
    if (version === undefined) throw new PlatformError('NOT_FOUND', 'App is not installed');
    const manifest = registry.getVersion(appId, version)?.manifest;
    if (!manifest) throw new PlatformError('NOT_FOUND', 'App is not installed');
    const routeIds = new Set((manifest.httpRoutes ?? []).map((r) => r.id));
    const fnIds = new Set(manifest.provides.functions.map((f) => f.id));
    for (const id of scopes.routes ?? []) {
      if (id !== '*' && !routeIds.has(id)) {
        throw new PlatformError('VALIDATION_FAILED', `Unknown route id "${id}" for ${appId}`);
      }
    }
    for (const id of scopes.functions ?? []) {
      if (id !== '*' && !fnIds.has(id)) {
        throw new PlatformError('VALIDATION_FAILED', `Unknown function id "${id}" for ${appId}`);
      }
    }
  }

  return {
    async handle(req, res, url) {
      const { pathname } = url;
      if (pathname !== '/_admin/api-keys' && pathname !== '/_admin/api-keys/revoke') return false;
      try {
        auth.requireAdmin(req);
        if (pathname === '/_admin/api-keys' && req.method === 'GET') {
          const appId = url.searchParams.get('app');
          if (appId === null || appId.length === 0 || appId.length > 128) {
            throw new PlatformError('INVALID_REQUEST', 'app query parameter is required');
          }
          send(res, 200, { ok: true, data: { keys: listApiKeys(db, appId) } });
          return true;
        }
        const owner = listUsers(db).find((u) => u.roles.includes('owner'));
        if (pathname === '/_admin/api-keys' && req.method === 'POST') {
          const body = parse(createBody, await readJsonBody(req));
          validateScopes(body.appId, body.scopes);
          const created = createApiKey(db, {
            appId: body.appId,
            name: body.name,
            scopes: body.scopes,
            createdBy: owner?.id ?? 'admin',
            ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
          });
          auditAdmin('api_key.create', created.record.createdBy, `app/${body.appId}`, {
            keyId: created.record.id,
            name: created.record.name,
            scopes: created.record.scopes,
          });
          // Never log the secret.
          logger.log('info', 'api-key.created', {
            keyId: created.record.id,
            appId: body.appId,
            principalId: created.record.principalId,
          });
          send(res, 201, { ok: true, data: { key: created.record, secret: created.secret } });
          return true;
        }
        if (pathname === '/_admin/api-keys/revoke' && req.method === 'POST') {
          const body = parse(revokeBody, await readJsonBody(req));
          if (!getApiKey(db, body.keyId)) throw new PlatformError('NOT_FOUND', 'Unknown API key');
          const key = revokeApiKey(db, body.keyId);
          auditAdmin('api_key.revoke', owner?.id ?? 'admin', `app/${key.appId}`, { keyId: key.id });
          logger.log('info', 'api-key.revoked', { keyId: key.id, appId: key.appId });
          send(res, 200, { ok: true, data: { key } });
          return true;
        }
        res.setHeader('allow', pathname === '/_admin/api-keys' ? 'GET, POST' : 'POST');
        throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
      } catch (err) {
        const pe =
          err instanceof PlatformError ? err : new PlatformError('INTERNAL', 'Internal error');
        logger.log('warn', 'api-key.http', { code: pe.code, path: pathname });
        if (!res.headersSent) sendError(res, pe);
        return true;
      }
    },
  };
}
