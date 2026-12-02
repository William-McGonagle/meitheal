import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { PlatformError } from '@meitheal/contracts';
import { schemaIrSchema } from '@meitheal/schema';
import {
  deploySchema,
  diffPublished,
  getSchemaVersion,
  listDeployments,
  listSchemaVersions,
  listSchemas,
  planDeployment,
  publishSchemaVersion,
  verifyDeploymentFingerprint,
  listUsers,
  type BusinessDatabaseManager,
} from '@meitheal/adapter-sqlite';
import type { AuthRoutes } from '../auth/auth-routes.js';
import { parse, readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';

/**
 * Local schema administration (CLI only, behind the per-run admin key). The admin channel acts as the
 * workspace owner: publishing and deploying a schema is the owner's decision, independent of installing
 * any app. Definitions arrive as canonical IR JSON and are re-validated here; nothing is executed.
 */

export interface SchemaRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  manager: BusinessDatabaseManager;
  logger: Logger;
}

export interface SchemaRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

const MAX_SCHEMA_BODY_BYTES = 512 * 1024;
const id = z.string().min(1).max(128);
const version = z.string().min(1).max(64);
const alias = z.string().min(1).max(64);

const publishBody = z
  .object({
    definition: z.unknown(),
    dependencies: z
      .array(z.object({ schemaId: id, version }).strict())
      .max(64)
      .optional(),
  })
  .strict();
const showBody = z.object({ schemaId: id, version: version.optional() }).strict();
const diffBody = z.object({ schemaId: id, from: version, to: version }).strict();
const targetBody = z.object({ database: alias, schemaId: id, version }).strict();
const deploymentsBody = z.object({ database: alias.optional(), schemaId: id.optional() }).strict();
const verifyBody = z.object({ deploymentId: id }).strict();

export function createSchemaRoutes(options: SchemaRoutesOptions): SchemaRoutes {
  const { db, auth, manager, logger } = options;

  async function route(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    auth.requireAdmin(req);
    if (pathname === '/_admin/schemas' && req.method === 'GET') {
      const schemas = listSchemas(db).map((schemaId) => {
        const versions = listSchemaVersions(db, schemaId);
        return {
          schemaId,
          versions: versions.map((v) => ({
            version: v.version,
            status: v.status,
            digest: v.digest,
          })),
        };
      });
      send(res, 200, { ok: true, data: { schemas } });
      return true;
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
    }
    const body = async () => readJsonBody(req, MAX_SCHEMA_BODY_BYTES);

    switch (pathname) {
      case '/_admin/schemas/publish': {
        const input = parse(publishBody, await body());
        const ir = schemaIrSchema.safeParse(input.definition);
        if (!ir.success) {
          throw new PlatformError('VALIDATION_FAILED', 'Definition is not a valid schema IR', {
            details: {
              issues: ir.error.issues
                .slice(0, 20)
                .map((i) => ({ path: i.path.join('.'), message: i.message })),
            },
          });
        }
        const owner = listUsers(db).find((u) => u.roles.includes('owner'));
        const published = await publishSchemaVersion(db, ir.data, {
          createdBy: owner?.id ?? 'admin',
          ...(input.dependencies ? { dependencies: input.dependencies } : {}),
        });
        logger.log('info', 'schema.published', {
          schemaId: published.schemaId,
          version: published.version,
        });
        send(res, 201, {
          ok: true,
          data: {
            schemaId: published.schemaId,
            version: published.version,
            digest: published.digest,
            status: published.status,
          },
        });
        return true;
      }
      case '/_admin/schemas/show': {
        const input = parse(showBody, await body());
        const found = input.version
          ? getSchemaVersion(db, input.schemaId, input.version)
          : listSchemaVersions(db, input.schemaId)
              .filter((v) => v.status === 'published')
              .at(-1);
        if (!found) throw new PlatformError('NOT_FOUND', 'Unknown schema version');
        send(res, 200, { ok: true, data: { schema: found } });
        return true;
      }
      case '/_admin/schemas/diff': {
        const input = parse(diffBody, await body());
        send(res, 200, {
          ok: true,
          data: { diff: diffPublished(db, input.schemaId, input.from, input.to) },
        });
        return true;
      }
      case '/_admin/schemas/plan': {
        const input = parse(targetBody, await body());
        const plan = await planDeployment(db, {
          databaseAlias: input.database,
          schemaId: input.schemaId,
          version: input.version,
        });
        send(res, 200, { ok: true, data: { plan } });
        return true;
      }
      case '/_admin/schemas/deploy': {
        const input = parse(targetBody, await body());
        const deployment = await deploySchema(manager, db, {
          databaseAlias: input.database,
          schemaId: input.schemaId,
          version: input.version,
        });
        logger.log('info', 'schema.deployed', {
          schemaId: input.schemaId,
          version: input.version,
          generation: deployment.physicalGeneration,
        });
        send(res, 201, { ok: true, data: { deployment } });
        return true;
      }
      case '/_admin/schemas/deployments': {
        const input = parse(deploymentsBody, await body());
        send(res, 200, {
          ok: true,
          data: {
            deployments: input.database ? listDeployments(db, input.database, input.schemaId) : [],
          },
        });
        return true;
      }
      case '/_admin/schemas/verify': {
        const input = parse(verifyBody, await body());
        const result = await verifyDeploymentFingerprint(manager, db, input.deploymentId);
        send(res, 200, { ok: true, data: { verification: result } });
        return true;
      }
      default:
        return false;
    }
  }

  return {
    async handle(req, res, url) {
      if (!url.pathname.startsWith('/_admin/schemas')) return false;
      try {
        return await route(req, res, url.pathname);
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
