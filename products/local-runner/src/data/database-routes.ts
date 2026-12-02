import { statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { PlatformError } from '@meitheal/contracts';
import {
  backupDatabase,
  backupWorkspace,
  createLogicalDatabase,
  getLogicalDatabase,
  listLogicalDatabases,
  logicalDatabasePath,
  type BusinessDatabaseManager,
  type LogicalDatabase,
} from '@meitheal/adapter-sqlite';
import type { WorkspacePaths } from '@meitheal/adapter-local';
import type { AuthRoutes } from '../auth/auth-routes.js';
import { reportedDatabaseStatus, type DatabaseHealthTracker } from './database-health.js';
import { parse, readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';

/**
 * Local administration of logical databases (CLI only, behind the per-run admin key). Business data is NOT
 * reachable here: this exposes the registry, sizes and backups, never SQL and never record contents. App
 * and browser access to data goes through the policy-enforced data gateway (Phase 06).
 */

export interface DatabaseRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  manager: BusinessDatabaseManager;
  paths: WorkspacePaths;
  logger: Logger;
  health: DatabaseHealthTracker;
}

export interface DatabaseRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

const aliasBody = z.object({ alias: z.string().min(1).max(64) }).strict();
const backupBody = z.object({ alias: z.string().min(1).max(64).optional() }).strict();

function view(paths: WorkspacePaths, d: LogicalDatabase, health: DatabaseHealthTracker) {
  let sizeBytes: number | null;
  try {
    sizeBytes = statSync(logicalDatabasePath(paths.databasesDir, d)).size;
  } catch {
    sizeBytes = null;
  }
  // The internal filename is deliberately not exposed: aliases and IDs are the only handles.
  return {
    id: d.id,
    alias: d.alias,
    status: reportedDatabaseStatus(d.status, d.alias, health),
    createdAt: d.createdAt,
    sizeBytes,
  };
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function createDatabaseRoutes(options: DatabaseRoutesOptions): DatabaseRoutes {
  const { db, auth, manager, paths, logger, health } = options;

  return {
    async handle(req, res, url) {
      if (!url.pathname.startsWith('/_admin/databases')) return false;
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

  async function route(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    auth.requireAdmin(req);

    if (pathname === '/_admin/databases' && req.method === 'GET') {
      send(res, 200, {
        ok: true,
        data: { databases: listLogicalDatabases(db).map((d) => view(paths, d, health)) },
      });
      return true;
    }
    if (req.method !== 'POST' && pathname !== '/_admin/databases') {
      res.setHeader('allow', 'POST');
      throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
    }

    if (pathname === '/_admin/databases' && req.method === 'POST') {
      const { alias } = parse(aliasBody, await readJsonBody(req));
      const created = createLogicalDatabase(db, { alias, databasesDir: paths.databasesDir });
      logger.log('info', 'database.created', { id: created.id, alias: created.alias });
      send(res, 201, { ok: true, data: { database: view(paths, created, health) } });
      return true;
    }
    if (pathname === '/_admin/databases/info') {
      const { alias } = parse(aliasBody, await readJsonBody(req));
      const found = getLogicalDatabase(db, alias);
      if (!found) throw new PlatformError('NOT_FOUND', 'Unknown database');
      send(res, 200, { ok: true, data: { database: view(paths, found, health) } });
      return true;
    }
    if (pathname === '/_admin/databases/backup') {
      const { alias } = parse(backupBody, await readJsonBody(req));
      const name = stamp();
      if (alias !== undefined) {
        const found = getLogicalDatabase(db, alias);
        if (!found) throw new PlatformError('NOT_FOUND', 'Unknown database');
        const destination = join(paths.backupsDir, `database-${found.alias}-${name}.sqlite`);
        const result = await backupDatabase(manager, found.alias, destination);
        logger.log('info', 'database.backup', { alias: found.alias });
        send(res, 200, {
          ok: true,
          data: {
            kind: 'database',
            alias: found.alias,
            destination,
            rowCounts: result.rowCounts,
          },
        });
      } else {
        const destination = join(paths.backupsDir, `workspace-${name}`);
        const manifest = await backupWorkspace({
          controlDb: db,
          controlDbPath: paths.controlDb,
          manager,
          destDir: destination,
        });
        logger.log('info', 'workspace.backup', { files: manifest.files.length });
        send(res, 200, {
          ok: true,
          data: { kind: 'workspace', destination, files: manifest.files.length },
        });
      }
      return true;
    }
    return false;
  }
}
