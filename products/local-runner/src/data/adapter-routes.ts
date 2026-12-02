import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { PlatformError, isValidVersion } from '@meitheal/contracts';
import { getSchemaVersion } from '@meitheal/adapter-sqlite';
import {
  deriveAdapter,
  explicitMappingsSchema,
  type DeriveAdapterResult,
  type ExplicitMappings,
} from '@meitheal/compatibility';
import type { AuthRoutes } from '../auth/auth-routes.js';
import { formatRequiredMappings, type AdapterStore } from './adapter-store.js';
import { parse, readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';

/**
 * Local adapter administration (CLI only, behind the per-run admin key).
 * Explicit mappings live on disk under `.platform/adapters/` — put validates by
 * deriving against the two published schema IRs and returns diagnostics.
 */

export interface AdapterRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  store: AdapterStore;
  logger: Logger;
}

export interface AdapterRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

const MAX_ADAPTER_BODY_BYTES = 128 * 1024;
const id = z.string().min(1).max(128);
const version = z.string().min(1).max(64).refine(isValidVersion, 'must be an exact semver string');

const putBody = z
  .object({
    schemaId: id,
    fromVersion: version,
    toVersion: version,
    mappings: z.unknown(),
  })
  .strict();

function deriveAgainstPublished(
  db: DatabaseSync,
  schemaId: string,
  fromVersion: string,
  toVersion: string,
  mappings: ExplicitMappings,
): DeriveAdapterResult {
  const consumer = getSchemaVersion(db, schemaId, fromVersion);
  const physical = getSchemaVersion(db, schemaId, toVersion);
  if (!consumer || consumer.status !== 'published') {
    throw new PlatformError('NOT_FOUND', 'Unknown consumer schema version');
  }
  if (!physical || physical.status !== 'published') {
    throw new PlatformError('NOT_FOUND', 'Unknown physical schema version');
  }
  return deriveAdapter(consumer.definition, physical.definition, { mappings });
}

export function createAdapterRoutes(options: AdapterRoutesOptions): AdapterRoutes {
  const { db, auth, store, logger } = options;

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    auth.requireAdmin(req);

    if (url.pathname === '/_admin/adapters' && req.method === 'GET') {
      const schemaId = url.searchParams.get('schemaId') ?? undefined;
      const fromVersion = url.searchParams.get('fromVersion') ?? undefined;
      const toVersion = url.searchParams.get('toVersion') ?? undefined;
      if (schemaId !== undefined && schemaId.length === 0) {
        throw new PlatformError('VALIDATION_FAILED', 'schemaId must be non-empty when provided');
      }
      if (
        (fromVersion !== undefined || toVersion !== undefined) &&
        (schemaId === undefined || fromVersion === undefined || toVersion === undefined)
      ) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          'fromVersion and toVersion require schemaId (and each other)',
        );
      }
      if (schemaId && fromVersion && toVersion) {
        const stored = await store.get(schemaId, fromVersion, toVersion);
        if (!stored) throw new PlatformError('NOT_FOUND', 'No adapter mappings stored');
        send(res, 200, {
          ok: true,
          data: {
            adapter: {
              schemaId: stored.schemaId,
              fromVersion: stored.fromVersion,
              toVersion: stored.toVersion,
              digest: stored.digest,
              mappings: stored.mappings,
            },
          },
        });
        return true;
      }
      const adapters = await store.list(schemaId);
      send(res, 200, { ok: true, data: { adapters } });
      return true;
    }

    if (url.pathname === '/_admin/adapters' && req.method === 'POST') {
      const input = parse(putBody, await readJsonBody(req, MAX_ADAPTER_BODY_BYTES));
      const parsed = explicitMappingsSchema.safeParse(input.mappings);
      if (!parsed.success) {
        throw new PlatformError('VALIDATION_FAILED', 'Mappings are not valid explicit mappings', {
          details: {
            issues: parsed.error.issues
              .slice(0, 20)
              .map((i) => ({ path: i.path.join('.'), message: i.message })),
          },
        });
      }
      const derived = deriveAgainstPublished(
        db,
        input.schemaId,
        input.fromVersion,
        input.toVersion,
        parsed.data,
      );
      if (!derived.adapter || derived.requiredMappings.length > 0) {
        throw new PlatformError(
          'CAPABILITY_UNAVAILABLE',
          `Adapter derivation incomplete: ${formatRequiredMappings(derived.requiredMappings) || 'see diagnostics'}`,
          {
            details: {
              diagnostics: derived.diagnostics.slice(0, 20),
              requiredMappings: derived.requiredMappings.slice(0, 20),
            },
          },
        );
      }
      const stored = await store.put(
        input.schemaId,
        input.fromVersion,
        input.toVersion,
        parsed.data,
      );
      logger.log('info', 'adapter.mappings.put', {
        schemaId: input.schemaId,
        from: input.fromVersion,
        to: input.toVersion,
        digest: stored.digest,
      });
      send(res, 201, {
        ok: true,
        data: {
          schemaId: stored.schemaId,
          fromVersion: stored.fromVersion,
          toVersion: stored.toVersion,
          digest: stored.digest,
          diagnostics: derived.diagnostics,
          requiredMappings: derived.requiredMappings,
        },
      });
      return true;
    }

    if (url.pathname === '/_admin/adapters' || url.pathname.startsWith('/_admin/adapters/')) {
      res.setHeader('allow', 'GET, POST');
      throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
    }
    return false;
  }

  return {
    async handle(req, res, url) {
      if (!url.pathname.startsWith('/_admin/adapters')) return false;
      try {
        return await route(req, res, url);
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
