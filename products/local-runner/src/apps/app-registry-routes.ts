import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { PlatformError } from '@meitheal/contracts';
import { manifestGrantRequestSchema } from '@meitheal/manifest';
import type { BusinessDatabaseManager } from '@meitheal/adapter-sqlite';
import type { WorkspacePaths } from '@meitheal/adapter-local';
import { isRollbackCompatible } from '@meitheal/registry';
import type { AuthRoutes } from '../auth/auth-routes.js';
import {
  createAppRegistryService,
  redactPlanSecrets,
  type AppRegistryService,
} from './app-registry-service.js';
import { parse, readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';

/**
 * App/release administration (CLI only, admin channel / ADR-0007).
 * Plans execute nothing; apply re-plans server-side and requires an exact digest match.
 */

export interface AppRegistryRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  manager: BusinessDatabaseManager;
  paths: WorkspacePaths;
  logger: Logger;
  /** Called after install/upgrade/uninstall/enable/disable/rollback activates a release. */
  onReleaseActivated?: () => void;
}

export interface AppRegistryRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  readonly service: AppRegistryService;
}

const MAX_BODY = 256 * 1024;
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const id = z.string().min(1).max(128);
const version = z.string().min(1).max(64);

const importBody = z.object({ path: z.string().min(1).max(4096) }).strict();

const planBody = z
  .object({
    kind: z.enum(['install', 'upgrade']).default('install'),
    artifactDigest: digest.optional(),
    appId: id.optional(),
    version: version.optional(),
  })
  .strict();

const schemaApprovalRef = z
  .object({
    schemaId: z.string().min(1).max(128),
    toVersion: z.string().min(1).max(64),
    databaseAlias: z.string().min(1).max(64),
  })
  .strict();

const applyBody = z
  .object({
    kind: z.enum(['install', 'upgrade']).default('install'),
    artifactDigest: digest,
    planDigest: digest,
    approval: z
      .object({
        approvedGrants: z.array(manifestGrantRequestSchema).max(256),
        /** Independent of grants (04.06). Defaults to [] only when the plan has no schema changes. */
        approvedSchemas: z.array(schemaApprovalRef).max(256).default([]),
        trustedArtifactDigest: digest,
        config: z.record(z.string(), z.string().max(16_384)).optional(),
      })
      .strict(),
  })
  .strict();

const appIdBody = z.object({ id }).strict();
const cleanupBody = z.object({ id, confirm: z.literal(true) }).strict();
const rollbackBody = z.object({ to: id }).strict();
const releasePlanBody = z
  .object({
    kind: z.enum(['rollback']).default('rollback'),
    to: id,
  })
  .strict();

export function createAppRegistryRoutes(options: AppRegistryRoutesOptions): AppRegistryRoutes {
  const { auth, logger } = options;
  const notifyRelease = (): void => {
    try {
      options.onReleaseActivated?.();
    } catch (error) {
      logger.log('error', 'apps.release_hook.failed', {
        message: error instanceof Error ? error.message : 'unknown',
      });
    }
  };
  const service = createAppRegistryService({
    db: options.db,
    manager: options.manager,
    paths: options.paths,
    logger,
  });

  async function route(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    url: URL,
  ): Promise<boolean> {
    auth.requireAdmin(req);

    if (pathname === '/_admin/apps' && req.method === 'GET') {
      send(res, 200, { ok: true, data: service.listApps() });
      return true;
    }
    if (pathname === '/_admin/apps/info' && req.method === 'GET') {
      const appId = url.searchParams.get('id');
      if (!appId) throw new PlatformError('VALIDATION_FAILED', 'id query parameter is required');
      send(res, 200, { ok: true, data: service.appInfo(appId) });
      return true;
    }
    if (pathname === '/_admin/releases' && req.method === 'GET') {
      send(res, 200, { ok: true, data: service.listReleases() });
      return true;
    }

    if (req.method !== 'POST') {
      res.setHeader('allow', 'GET, POST');
      throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
    }
    const body = async () => readJsonBody(req, MAX_BODY);

    switch (pathname) {
      case '/_admin/apps/import': {
        const input = parse(importBody, await body());
        const imported = await service.importArtifact(input.path);
        send(res, 201, {
          ok: true,
          data: {
            digest: imported.digest,
            appId: imported.appId,
            version: imported.version,
            relativePath: imported.relativePath,
          },
        });
        return true;
      }
      case '/_admin/apps/plan': {
        const input = parse(planBody, await body());
        const candidate = await service.resolveCandidate({
          ...(input.artifactDigest !== undefined ? { artifactDigest: input.artifactDigest } : {}),
          ...(input.appId !== undefined ? { appId: input.appId } : {}),
          ...(input.version !== undefined ? { version: input.version } : {}),
        });
        const kind = input.kind ?? 'install';
        const result = await service.planForKind(
          kind,
          candidate.manifest,
          candidate.artifactDigest,
        );
        send(res, 200, {
          ok: true,
          data: {
            ok: result.ok,
            plan: result.plan ? redactPlanSecrets(result.plan) : null,
            diagnostics: result.diagnostics,
          },
        });
        return true;
      }
      case '/_admin/apps/apply': {
        const input = parse(applyBody, await body());
        const candidate = await service.resolveCandidate({
          artifactDigest: input.artifactDigest,
        });
        if (input.approval.trustedArtifactDigest !== input.artifactDigest) {
          throw new PlatformError(
            'CONFLICT',
            'trustedArtifactDigest must equal the plan artifact digest',
          );
        }
        const approvedGrants = input.approval.approvedGrants.map((g) => {
          const base = {
            resource: g.resource,
            operations: g.operations,
          };
          return g.fields === undefined ? base : { ...base, fields: g.fields };
        });
        const result = await service.applyApproved(
          input.kind ?? 'install',
          candidate.manifest,
          candidate.artifactDigest,
          {
            planDigest: input.planDigest as never,
            artifactDigest: input.artifactDigest as never,
            approvedGrants,
            approvedSchemas: input.approval.approvedSchemas,
            ...(input.approval.config !== undefined ? { config: input.approval.config } : {}),
          },
        );
        notifyRelease();
        send(res, 201, {
          ok: true,
          data: {
            releaseId: result.release.releaseId,
            releaseDigest: result.release.digest,
            installationId: result.installationId,
            planDigest: result.plan.digest,
            appId: result.plan.appId,
            version: result.plan.version,
          },
        });
        return true;
      }
      case '/_admin/apps/disable': {
        const input = parse(appIdBody, await body());
        const release = await service.setAppEnabled(input.id, false);
        notifyRelease();
        send(res, 200, { ok: true, data: { releaseId: release.releaseId, appId: input.id } });
        return true;
      }
      case '/_admin/apps/enable': {
        const input = parse(appIdBody, await body());
        const release = await service.setAppEnabled(input.id, true);
        notifyRelease();
        send(res, 200, { ok: true, data: { releaseId: release.releaseId, appId: input.id } });
        return true;
      }
      case '/_admin/apps/uninstall': {
        const input = parse(appIdBody, await body());
        const result = await service.applyUninstall(input.id);
        notifyRelease();
        send(res, 200, {
          ok: true,
          data: {
            releaseId: result.release.releaseId,
            appId: input.id,
            planDigest: result.plan.digest,
          },
        });
        return true;
      }
      case '/_admin/apps/cleanup': {
        const input = parse(cleanupBody, await body());
        const result = await service.applyCleanup(input.id, true);
        send(res, 200, { ok: true, data: result });
        return true;
      }
      case '/_admin/releases/plan': {
        const input = parse(releasePlanBody, await body());
        const active = service.activeRelease();
        if (!active) throw new PlatformError('NOT_FOUND', 'No active release');
        const target = service.reg.getRelease(input.to);
        if (!target) throw new PlatformError('NOT_FOUND', `Unknown release ${input.to}`);
        // Compatibility preview only — nothing is executed.
        const schemaState = {
          deployments: target.apps.flatMap((a) =>
            a.schemaDeployments.map((p) => ({
              schemaId: p.schemaId,
              version: p.version,
              digest: p.digest,
              databaseAlias: p.databaseAlias,
              satisfiesPrior: true,
            })),
          ),
        };
        const compat = isRollbackCompatible(active, target, schemaState);
        send(res, 200, {
          ok: true,
          data: {
            kind: 'rollback',
            from: active.releaseId,
            to: target.releaseId,
            compatible: compat.ok,
            reasons: compat.reasons,
          },
        });
        return true;
      }
      case '/_admin/releases/apply': {
        // Alias for rollback apply when kind=rollback; kept for CLI symmetry with "release apply".
        const input = parse(rollbackBody, await body());
        const rolled = await service.rollbackRelease(input.to);
        notifyRelease();
        send(res, 200, {
          ok: true,
          data: { releaseId: rolled.releaseId, digest: rolled.digest },
        });
        return true;
      }
      case '/_admin/releases/rollback': {
        const input = parse(rollbackBody, await body());
        const rolled = await service.rollbackRelease(input.to);
        notifyRelease();
        send(res, 200, {
          ok: true,
          data: { releaseId: rolled.releaseId, digest: rolled.digest },
        });
        return true;
      }
      default:
        return false;
    }
  }

  return {
    service,
    async handle(req, res, url) {
      if (
        !url.pathname.startsWith('/_admin/apps') &&
        !url.pathname.startsWith('/_admin/releases')
      ) {
        return false;
      }
      try {
        return await route(req, res, url.pathname, url);
      } catch (error) {
        if (res.headersSent) return true;
        if (error instanceof PlatformError) {
          sendError(res, error);
          return true;
        }
        logger.log('error', 'http.unhandled', {
          message: (error as Error).message,
          stack: (error as Error).stack?.slice(0, 500),
        });
        sendError(res, new PlatformError('INTERNAL', 'Internal error'));
        return true;
      }
    },
  };
}
