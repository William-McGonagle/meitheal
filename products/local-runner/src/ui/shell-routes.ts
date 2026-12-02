import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlatformError } from '@meitheal/contracts';
import {
  diffPublished,
  getMigrationRun,
  getSchemaVersion,
  listDeployments,
  listLogicalDatabases,
  listSchemaVersions,
  listSchemas,
  listUsers,
  logicalDatabasePath,
  type BusinessDatabaseManager,
} from '@meitheal/adapter-sqlite';
import type { PolicyService } from '../auth/policy-service.js';
import type { Workspace } from '@meitheal/adapter-local';
import type { AuthRoutes } from '../auth/auth-routes.js';
import { createAppRegistryService } from '../apps/app-registry-service.js';
import { reportedDatabaseStatus, type DatabaseHealthTracker } from '../data/database-health.js';
import { errorBody, send, sendError } from '../runtime/http-util.js';
import { tailLines, type Logger } from '../runtime/logger.js';
import { RUNNER_VERSION } from '../runtime/runtime-info.js';
import type { FunctionsRegistry } from '../functions/functions-registry.js';
import type { FunctionInvoker } from '../functions/functions-invoke.js';
import { toCatalogDetail, toCatalogItem } from '../functions/functions-catalog.js';
import { listLinkedApps } from '../apps/linked-apps.js';
import { readReloadEpoch } from '../workspace/dev-overlay.js';

/**
 * Browser-shell surface: a small read-only JSON API for the trusted shell (`/api/*`) plus the static,
 * pre-built shell bundle. Everything under `/api` requires a valid session; the shell is just a client of
 * the same authenticated gateway as any other caller and gets no privileged side door.
 */

/**
 * Build shell CSP. When React guests are enabled, pass their origins so `frame-src` allowlists them (ADR-0012).
 * Default keeps `frame-src 'none'` (pre-guest hardening).
 */
export function buildShellCsp(guestFrameOrigins: readonly string[] = []): string {
  const frameSrc =
    guestFrameOrigins.length === 0
      ? "'none'"
      : guestFrameOrigins.map((o) => o.replace(/\/$/, '')).join(' ');
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    `frame-src ${frameSrc}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** Default shell CSP with no guest frames. */
export const SHELL_CSP = buildShellCsp([]);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

/** Locate the built shell: packaged next to the runner, or the monorepo build output. */
export function resolveShellDir(): string | undefined {
  const candidates = [
    fileURLToPath(new URL('../../shell/', import.meta.url)),
    fileURLToPath(new URL('../../../../apps/local-shell/dist/', import.meta.url)),
  ];
  return candidates.find((dir) => existsSync(join(dir, 'index.html')));
}

export interface ShellRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  policy: PolicyService;
  workspace: Workspace;
  logFile: string;
  /** Directory containing the built shell, or undefined when not built. */
  shellDir: string | undefined;
  startedAt: number;
  instanceId: string;
  epoch: number;
  logger: Logger;
  health: DatabaseHealthTracker;
  /** Required for apps/releases inventory (same manager as admin routes). */
  manager: BusinessDatabaseManager;
  /** Active-release function catalog for the explorer. */
  functions: FunctionsRegistry;
  invoker: FunctionInvoker;
  testMode: boolean;
}

export interface ShellRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

const RESERVED_PREFIXES = ['/api/', '/rpc/', '/auth/', '/_admin/'];

export function createShellRoutes(options: ShellRoutesOptions): ShellRoutes {
  const { auth, db } = options;
  const shellRoot = options.shellDir ? realpathSync(options.shellDir) : undefined;
  const apps = createAppRegistryService({
    db,
    manager: options.manager,
    paths: options.workspace.paths,
    logger: options.logger,
  });

  function api(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    if (req.method !== 'GET') {
      res.setHeader('allow', 'GET');
      throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
    }
    if (req.headers.origin !== undefined && !auth.isOwnOrigin(req.headers.origin)) {
      throw new PlatformError('PERMISSION_DENIED', 'Request origin is not allowed');
    }
    const actor = auth.authenticate(req);
    if (!actor) throw new PlatformError('UNAUTHENTICATED', 'Authentication required');
    const who = { userId: actor.user.id, roles: actor.user.roles };

    switch (url.pathname) {
      case '/api/workspace': {
        options.policy.require(who, 'workspace', 'read');
        const { file } = options.workspace;
        send(res, 200, {
          ok: true,
          data: {
            workspace: { id: file.workspaceId, name: file.name ?? null, createdAt: file.createdAt },
            runner: {
              version: RUNNER_VERSION,
              epoch: options.epoch,
              instanceId: options.instanceId,
              uptimeMs: Date.now() - options.startedAt,
            },
            user: {
              id: actor.user.id,
              displayName: actor.user.displayName,
              roles: actor.user.roles,
            },
          },
        });
        return true;
      }
      case '/api/dev': {
        // Hot-reload signal for the shell: poll reloadEpoch; last-good overlays retained on broken builds.
        options.policy.require(who, 'workspace', 'read');
        const linked = listLinkedApps(options.workspace.paths);
        send(res, 200, {
          ok: true,
          data: {
            reloadEpoch: readReloadEpoch(options.workspace.paths),
            linkedApps: linked.map((a) => ({
              appId: a.appId,
              trusted: a.trusted,
              relativePath: a.relativePath,
            })),
            note: 'Linked source is not an immutable installed release. Destructive schemas/grants are never auto-applied.',
          },
        });
        return true;
      }
      case '/api/logs': {
        options.policy.require(who, 'workspace/logs', 'read');
        const raw = url.searchParams.get('lines');
        const n = raw === null ? 200 : Number(raw);
        if (!Number.isInteger(n) || n < 1 || n > 1000) {
          throw new PlatformError('VALIDATION_FAILED', 'lines must be an integer from 1 to 1000');
        }
        const lines = existsSync(options.logFile) ? tailLines(options.logFile, n) : [];
        send(res, 200, { ok: true, data: { lines } });
        return true;
      }
      case '/api/users': {
        options.policy.require(who, 'workspace/users', 'read');
        const users = listUsers(db).map((u) => ({
          id: u.id,
          displayName: u.displayName,
          roles: u.roles,
          disabled: u.disabledAt !== null,
        }));
        send(res, 200, { ok: true, data: { users } });
        return true;
      }
      case '/api/databases': {
        // Inventory metadata only (no contents, no file names). Record contents go through the data gateway.
        options.policy.require(who, 'workspace/databases', 'read');
        const databases = listLogicalDatabases(db).map((d) => {
          let sizeBytes: number | null;
          try {
            sizeBytes = statSync(logicalDatabasePath(options.workspace.paths.databasesDir, d)).size;
          } catch {
            sizeBytes = null;
          }
          return {
            alias: d.alias,
            id: d.id,
            status: reportedDatabaseStatus(d.status, d.alias, options.health),
            createdAt: d.createdAt,
            sizeBytes,
            deployments: listDeployments(db, d.alias).map((x) => ({
              id: x.id,
              schemaId: x.schemaId,
              version: x.version,
              generation: x.physicalGeneration,
              deployedAt: x.deployedAt,
            })),
          };
        });
        send(res, 200, { ok: true, data: { databases } });
        return true;
      }
      case '/api/migrations': {
        options.policy.require(who, 'workspace/schemas', 'read');
        const rows = db
          .prepare(`SELECT id FROM migration_runs ORDER BY created_at DESC LIMIT 100`)
          .all() as Array<{ id: string }>;
        const runs = [];
        for (const row of rows) {
          const report = getMigrationRun(db, row.id);
          if (!report) continue;
          runs.push({
            id: report.runId,
            status: report.status,
            database: report.plan.databaseAlias,
            schemaId: report.plan.schemaId,
            fromVersion: report.plan.fromVersion,
            toVersion: report.plan.toVersion,
            currentStep: report.currentStep,
          });
        }
        send(res, 200, { ok: true, data: { runs } });
        return true;
      }
      case '/api/schemas': {
        options.policy.require(who, 'workspace/schemas', 'read');
        const schemas = listSchemas(db).map((schemaId) => ({
          schemaId,
          versions: listSchemaVersions(db, schemaId)
            .filter((v) => v.status === 'published')
            .map((v) => ({ version: v.version, digest: v.digest, createdAt: v.createdAt })),
        }));
        send(res, 200, { ok: true, data: { schemas } });
        return true;
      }
      case '/api/schemas/version': {
        options.policy.require(who, 'workspace/schemas', 'read');
        const schemaId = url.searchParams.get('schemaId');
        const version = url.searchParams.get('version');
        if (!schemaId || !version) {
          throw new PlatformError('VALIDATION_FAILED', 'schemaId and version are required');
        }
        const found = getSchemaVersion(db, schemaId, version);
        if (!found || found.status !== 'published') {
          throw new PlatformError('NOT_FOUND', 'Unknown schema version');
        }
        send(res, 200, {
          ok: true,
          data: {
            schema: {
              schemaId: found.schemaId,
              version: found.version,
              digest: found.digest,
              createdAt: found.createdAt,
              dependencies: found.dependencies,
              definition: found.definition,
            },
          },
        });
        return true;
      }
      case '/api/schemas/diff': {
        options.policy.require(who, 'workspace/schemas', 'read');
        const schemaId = url.searchParams.get('schemaId');
        const from = url.searchParams.get('from');
        const to = url.searchParams.get('to');
        if (!schemaId || !from || !to) {
          throw new PlatformError('VALIDATION_FAILED', 'schemaId, from and to are required');
        }
        send(res, 200, { ok: true, data: { diff: diffPublished(db, schemaId, from, to) } });
        return true;
      }
      case '/api/access': {
        send(res, 200, { ok: true, data: { permissions: options.policy.permissionsFor(who) } });
        return true;
      }
      case '/api/apps': {
        options.policy.require(who, 'workspace/apps', 'read');
        send(res, 200, { ok: true, data: apps.listApps() });
        return true;
      }
      case '/api/apps/info': {
        options.policy.require(who, 'workspace/apps', 'read');
        const appId = url.searchParams.get('id');
        if (!appId) {
          throw new PlatformError('VALIDATION_FAILED', 'id is required');
        }
        send(res, 200, { ok: true, data: apps.appInfo(appId) });
        return true;
      }
      case '/api/releases': {
        options.policy.require(who, 'workspace/releases', 'read');
        send(res, 200, { ok: true, data: apps.listReleases() });
        return true;
      }
      case '/api/releases/diff': {
        options.policy.require(who, 'workspace/releases', 'read');
        const from = url.searchParams.get('from');
        const to = url.searchParams.get('to');
        if (!from || !to) {
          throw new PlatformError('VALIDATION_FAILED', 'from and to release ids are required');
        }
        send(res, 200, { ok: true, data: apps.diffReleasesById(from, to) });
        return true;
      }
      case '/api/functions': {
        options.policy.require(who, 'workspace/functions', 'read');
        options.functions.refresh();
        const active = options.functions.getActiveRelease();
        const list = options.functions.list().map(toCatalogItem);
        send(res, 200, {
          ok: true,
          data: {
            activeReleaseId: active?.releaseId ?? null,
            functions: list,
            testMode: options.testMode,
          },
        });
        return true;
      }
      case '/api/functions/info': {
        options.policy.require(who, 'workspace/functions', 'read');
        const id = url.searchParams.get('id');
        if (!id) {
          throw new PlatformError('VALIDATION_FAILED', 'id is required');
        }
        const version = url.searchParams.get('version') ?? undefined;
        options.functions.refresh();
        const found =
          version !== undefined ? options.functions.get(id, version) : options.functions.get(id);
        if (!found) {
          throw new PlatformError('NOT_FOUND', 'Unknown function');
        }
        send(res, 200, {
          ok: true,
          data: { function: toCatalogDetail(found), testMode: options.testMode },
        });
        return true;
      }
      case '/api/function-logs': {
        options.policy.require(who, 'workspace/functions', 'read');
        const limitRaw = url.searchParams.get('limit');
        const limit =
          limitRaw !== null && /^\d+$/.test(limitRaw) ? Math.min(200, Number(limitRaw)) : 50;
        const contractId = url.searchParams.get('contractId') ?? undefined;
        const correlationId = url.searchParams.get('correlationId') ?? undefined;
        let logs = [...options.invoker.recentLogs(Math.min(500, limit * 4))];
        if (contractId !== undefined) {
          logs = logs.filter((l) => l.contractId === contractId);
        }
        if (correlationId !== undefined) {
          logs = logs.filter((l) => l.correlationId === correlationId);
        }
        send(res, 200, { ok: true, data: { logs: logs.slice(-limit) } });
        return true;
      }
      default:
        return false;
    }
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
    }
    if (!shellRoot) {
      send(res, 404, errorBody('NOT_FOUND', 'The shell bundle is not built (run "pnpm build")'));
      return true;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new PlatformError('INVALID_REQUEST', 'Malformed path');
    }
    if (decoded.includes('\0') || decoded.includes('\\')) {
      throw new PlatformError('INVALID_REQUEST', 'Malformed path');
    }
    const relative = decoded === '/' ? 'index.html' : decoded.slice(1);
    // No dotfiles, no traversal segments: assets are plain hashed files.
    if (relative.split('/').some((seg) => seg === '' || seg.startsWith('.'))) {
      send(res, 404, errorBody('NOT_FOUND', 'Not found'));
      return true;
    }
    const candidate = resolve(shellRoot, relative);
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch {
      send(res, 404, errorBody('NOT_FOUND', 'Not found'));
      return true;
    }
    if (!real.startsWith(shellRoot + sep) || !statSync(real).isFile()) {
      send(res, 404, errorBody('NOT_FOUND', 'Not found'));
      return true;
    }
    const type = MIME[extname(real).toLowerCase()];
    if (type === undefined) {
      send(res, 404, errorBody('NOT_FOUND', 'Not found'));
      return true;
    }
    const body = readFileSync(real);
    const isHtml = type.startsWith('text/html');
    res.writeHead(200, {
      'content-type': type,
      'content-length': body.length,
      'x-content-type-options': 'nosniff',
      'cache-control': isHtml ? 'no-store' : 'no-cache',
      'referrer-policy': 'no-referrer',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
      ...(isHtml
        ? {
            'content-security-policy': SHELL_CSP,
            'x-frame-options': 'DENY',
            'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
          }
        : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }

  return {
    async handle(req, res, url) {
      const { pathname } = url;
      try {
        if (pathname.startsWith('/api/')) return api(req, res, url);
        if (pathname === '/healthz' || RESERVED_PREFIXES.some((p) => pathname.startsWith(p)))
          return false;
        return serveStatic(req, res, pathname);
      } catch (error) {
        if (res.headersSent) return true;
        if (error instanceof PlatformError) {
          sendError(res, error);
          return true;
        }
        options.logger.log('error', 'http.unhandled', { message: (error as Error).message });
        sendError(res, new PlatformError('INTERNAL', 'Internal error'));
        return true;
      }
    },
  };
}
