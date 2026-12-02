import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { PlatformError, isValidVersion } from '@meitheal/contracts';
import { verifyCsrf } from '@meitheal/adapter-sqlite';
import type { AuthRoutes } from '../auth/auth-routes.js';
import type { DataGateway } from './data-gateway.js';
import { parse, readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';

/**
 * Browser data endpoint: `POST /api/data/query`. It is a thin transport over the same {@link DataGateway} every
 * other caller uses (no side door for the shell). A browser session needs the cookie, our own Origin and the
 * CSRF header because cookies are sent ambiently. Audit rows carry the operation and outcome, never values.
 *
 * Optional `consumerVersion` (exact semver) pins the client's schema contract for version translation.
 * When translation runs, the response includes `adapted: { consumerVersion, physicalVersion }`.
 */

export interface DataRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  gateway: DataGateway;
  logger: Logger;
}

export interface DataRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

const MAX_DATA_BODY_BYTES = 256 * 1024;
const requestBody = z
  .object({
    database: z.string().min(1).max(64),
    schemaId: z.string().min(1).max(128),
    query: z.unknown(),
    consumerVersion: z
      .string()
      .min(1)
      .max(64)
      .refine(isValidVersion, 'must be an exact semver string')
      .optional(),
  })
  .strict();

export function createDataRoutes(options: DataRoutesOptions): DataRoutes {
  const { db, auth, gateway, logger } = options;

  function audit(
    userId: string,
    resource: string,
    outcome: 'success' | 'denied' | 'failure',
    details: Record<string, unknown>,
  ): void {
    db.prepare(
      `INSERT INTO audit_records (at, actor_kind, actor_id, action, resource, outcome, correlation_id, details_json)
       VALUES (?, 'user', ?, 'data.query', ?, ?, NULL, ?)`,
    ).run(
      new Date().toISOString(),
      userId,
      resource.slice(0, 256),
      outcome,
      JSON.stringify(details),
    );
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
    }
    const actor = auth.authenticate(req);
    const sessionToken = auth.sessionToken(req);
    if (!actor || !sessionToken)
      throw new PlatformError('UNAUTHENTICATED', 'Authentication required');
    auth.requireOwnOrigin(req);
    const csrf = req.headers['x-csrf-token'];
    if (!verifyCsrf(sessionToken, typeof csrf === 'string' ? csrf : undefined)) {
      throw new PlatformError('PERMISSION_DENIED', 'Missing or invalid CSRF token');
    }
    const body = parse(requestBody, await readJsonBody(req, MAX_DATA_BODY_BYTES));
    const op = (body.query as { op?: unknown } | null)?.op;
    const resource = `db/${body.database}`;
    try {
      const response = await gateway.execute(
        { userId: actor.user.id, roles: actor.user.roles },
        {
          database: body.database,
          schemaId: body.schemaId,
          query: body.query,
          ...(body.consumerVersion !== undefined ? { consumerVersion: body.consumerVersion } : {}),
        },
      );
      audit(actor.user.id, resource, 'success', {
        op: typeof op === 'string' ? op : null,
        adapted: response.adapted ?? null,
      });
      send(res, 200, {
        ok: true,
        data: {
          result: response.result,
          ...(response.adapted ? { adapted: response.adapted } : {}),
        },
      });
    } catch (error) {
      const code = error instanceof PlatformError ? error.code : 'INTERNAL';
      audit(actor.user.id, resource, code === 'PERMISSION_DENIED' ? 'denied' : 'failure', {
        op: typeof op === 'string' ? op : null,
        code,
      });
      throw error;
    }
    return true;
  }

  return {
    async handle(req, res, url) {
      if (url.pathname !== '/api/data/query') return false;
      try {
        return await route(req, res);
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
