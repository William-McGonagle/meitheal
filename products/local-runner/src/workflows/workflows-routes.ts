/**
 * Admin + shell HTTP routes for durable workflows (Phase 12.07–12.08).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, isJsonValue } from '@meitheal/contracts';
import { verifyCsrf } from '@meitheal/adapter-sqlite';
import type { AuthRoutes } from '../auth/auth-routes.js';
import { readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';
import type { PolicyService } from '../auth/policy-service.js';
import type { WorkflowsService } from './workflows-service.js';

const MAX_BODY = 512 * 1024;

export interface WorkflowsRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

export interface WorkflowsRoutesOptions {
  readonly db: DatabaseSync;
  readonly auth: AuthRoutes;
  readonly workflows: WorkflowsService;
  readonly logger: Logger;
  readonly policy?: PolicyService;
  readonly testMode?: boolean;
  readonly resolveInstallation?: (
    appId: string,
  ) => { installationId: string; appId: string; version: string } | undefined;
}

export function createWorkflowsRoutes(options: WorkflowsRoutesOptions): WorkflowsRoutes {
  return {
    async handle(req, res, url) {
      try {
        const isAdmin = url.pathname.startsWith('/_admin/workflows');
        const isApi =
          url.pathname.startsWith('/api/workflows') || url.pathname.startsWith('/api/approvals');
        if (!isAdmin && !isApi) return false;

        if (isAdmin) {
          options.auth.requireAdmin(req);
          return await handleAdmin(req, res, url, options);
        }

        return await handleShellApi(req, res, url, options);
      } catch (err) {
        if (err instanceof PlatformError) {
          sendError(res, err);
          return true;
        }
        options.logger.log('error', 'workflows.route', {
          message: err instanceof Error ? err.message : 'unknown',
        });
        sendError(res, new PlatformError('INTERNAL', 'Internal error'));
        return true;
      }
    },
  };
}

async function handleShellApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: WorkflowsRoutesOptions,
): Promise<boolean> {
  const actor = options.auth.authenticate(req);
  if (!actor) throw new PlatformError('UNAUTHENTICATED', 'Authentication required');
  if (req.headers.origin !== undefined) options.auth.requireOwnOrigin(req);
  const who = { userId: actor.user.id, roles: actor.user.roles };
  const policy = options.policy;

  if (
    (url.pathname === '/api/workflows/runs' || url.pathname === '/api/workflows') &&
    req.method === 'GET'
  ) {
    policy?.require(who, 'workspace/workflows', 'read');
    send(res, 200, {
      ok: true,
      data: {
        runs: options.workflows.listRuns({ limit: 100 }),
        workflows: options.workflows.listDefinitions(),
      },
    });
    return true;
  }

  if (
    (url.pathname === '/api/workflows/approvals' || url.pathname === '/api/approvals') &&
    req.method === 'GET'
  ) {
    policy?.require(who, 'workspace/workflows', 'read');
    send(res, 200, {
      ok: true,
      data: { approvals: options.workflows.listApprovals({ status: 'pending' }) },
    });
    return true;
  }

  if (
    (url.pathname === '/api/approvals/decide' ||
      url.pathname === '/api/workflows/approvals/decide') &&
    req.method === 'POST'
  ) {
    const sessionToken = options.auth.sessionToken(req);
    if (!sessionToken) throw new PlatformError('UNAUTHENTICATED', 'Authentication required');
    options.auth.requireOwnOrigin(req);
    const csrf = req.headers['x-csrf-token'];
    if (!verifyCsrf(sessionToken, typeof csrf === 'string' ? csrf : undefined)) {
      throw new PlatformError('PERMISSION_DENIED', 'Missing or invalid CSRF token');
    }
    policy?.require(who, 'workspace/workflows', 'admin');
    const body = (await readJsonBody(req, MAX_BODY)) as {
      id?: string;
      decision?: string;
      comment?: string;
    };
    if (
      typeof body.id !== 'string' ||
      (body.decision !== 'approved' && body.decision !== 'denied')
    ) {
      throw new PlatformError('INVALID_REQUEST', 'id and decision (approved|denied) required');
    }
    const result = await options.workflows.decideApproval({
      approvalId: body.id,
      decision: body.decision,
      actorUserId: actor.user.id,
      ...(typeof body.comment === 'string' ? { comment: body.comment } : {}),
    });
    send(res, 200, { ok: true, data: result });
    return true;
  }

  throw new PlatformError('NOT_FOUND', 'Not found');
}

async function handleAdmin(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: WorkflowsRoutesOptions,
): Promise<boolean> {
  if (url.pathname === '/_admin/workflows' && req.method === 'GET') {
    send(res, 200, {
      ok: true,
      data: {
        workflows: options.workflows.listDefinitions().map((d) => ({
          id: d.id,
          version: d.version,
          appId: d.appId,
          installationId: d.installationId,
          irDigest: d.irDigest,
        })),
      },
    });
    return true;
  }

  if (url.pathname === '/_admin/workflows/register' && req.method === 'POST') {
    const body = (await readJsonBody(req, MAX_BODY)) as {
      appId?: string;
      ir?: unknown;
      catalog?: unknown;
    };
    if (typeof body.appId !== 'string' || body.ir === undefined) {
      throw new PlatformError('INVALID_REQUEST', 'appId and ir required');
    }
    const inst = options.resolveInstallation?.(body.appId);
    if (!inst) throw new PlatformError('NOT_FOUND', `installation for ${body.appId} not found`);
    const result = options.workflows.registerDefinition({
      installationId: inst.installationId,
      appId: inst.appId,
      ir: body.ir,
      ...(body.catalog && typeof body.catalog === 'object'
        ? { catalog: body.catalog as never }
        : {}),
    });
    send(res, 200, { ok: true, data: result });
    return true;
  }

  if (url.pathname === '/_admin/workflows/run' && req.method === 'POST') {
    const body = (await readJsonBody(req, MAX_BODY)) as {
      workflowId?: string;
      version?: string;
      appId?: string;
      input?: unknown;
      dedupeKey?: string;
      actorUserId?: string;
    };
    if (
      typeof body.workflowId !== 'string' ||
      typeof body.version !== 'string' ||
      typeof body.appId !== 'string'
    ) {
      throw new PlatformError('INVALID_REQUEST', 'workflowId, version, and appId required');
    }
    if (typeof body.actorUserId !== 'string') {
      throw new PlatformError('INVALID_REQUEST', 'actorUserId required');
    }
    const inst = options.resolveInstallation?.(body.appId);
    if (!inst) throw new PlatformError('NOT_FOUND', `installation for ${body.appId} not found`);
    const input = body.input ?? {};
    if (!isJsonValue(input)) {
      throw new PlatformError('VALIDATION_FAILED', 'input must be JSON');
    }
    const result = await options.workflows.start({
      workflowId: body.workflowId,
      version: body.version,
      installationId: inst.installationId,
      appId: inst.appId,
      input,
      actorUserId: body.actorUserId,
      triggerKind: 'manual',
      ...(typeof body.dedupeKey === 'string' ? { dedupeKey: body.dedupeKey } : {}),
    });
    send(res, 200, { ok: true, data: result });
    return true;
  }

  if (url.pathname === '/_admin/workflows/runs' && req.method === 'GET') {
    const status = url.searchParams.get('status') ?? undefined;
    const workflowId = url.searchParams.get('workflowId') ?? undefined;
    send(res, 200, {
      ok: true,
      data: {
        runs: options.workflows.listRuns({
          ...(status
            ? {
                status: status as 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled',
              }
            : {}),
          ...(workflowId ? { workflowId } : {}),
        }),
      },
    });
    return true;
  }

  if (url.pathname.startsWith('/_admin/workflows/runs/') && req.method === 'GET') {
    const id = decodeURIComponent(url.pathname.slice('/_admin/workflows/runs/'.length));
    const run = options.workflows.getRun(id);
    if (!run) throw new PlatformError('NOT_FOUND', `run ${id} not found`);
    send(res, 200, { ok: true, data: { run } });
    return true;
  }

  if (url.pathname === '/_admin/workflows/approvals' && req.method === 'GET') {
    send(res, 200, {
      ok: true,
      data: { approvals: options.workflows.listApprovals({ status: 'pending' }) },
    });
    return true;
  }

  if (url.pathname === '/_admin/workflows/approvals/decide' && req.method === 'POST') {
    const body = (await readJsonBody(req, MAX_BODY)) as {
      id?: string;
      decision?: string;
      comment?: string;
      actorUserId?: string;
    };
    if (
      typeof body.id !== 'string' ||
      (body.decision !== 'approved' && body.decision !== 'denied')
    ) {
      throw new PlatformError('INVALID_REQUEST', 'id and decision (approved|denied) required');
    }
    if (typeof body.actorUserId !== 'string') {
      throw new PlatformError('INVALID_REQUEST', 'actorUserId required');
    }
    const result = await options.workflows.decideApproval({
      approvalId: body.id,
      decision: body.decision,
      actorUserId: body.actorUserId,
      ...(typeof body.comment === 'string' ? { comment: body.comment } : {}),
    });
    send(res, 200, { ok: true, data: result });
    return true;
  }

  if (url.pathname === '/_admin/workflows/tick' && req.method === 'POST') {
    send(res, 200, { ok: true, data: await options.workflows.tickOnce() });
    return true;
  }

  throw new PlatformError('NOT_FOUND', 'Not found');
}
