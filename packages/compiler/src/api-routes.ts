/**
 * Discover Next-like HTTP API routes under `api/` (ADR-0013).
 *
 * `api/v1/customers/route.ts` → public path `/v1/customers` (the runner mounts it under
 * `/api/apps/<appId>`). `[id]` directories become `:id` params.
 *
 * A route module exports HTTP method handlers (`GET`, `POST`, ...) and a required
 * `metadata = { id, version? }`. Auth defaults to `api-key`; `"use no-auth"` / `"use session"`
 * at the top of the file override it.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { ErrorCode } from '@meitheal/contracts';
import { HTTP_METHODS, type AuthMode, type ManifestHttpRoute } from '@meitheal/manifest';
import { parseSourceDirectives } from './directives.js';
import { CompilerError, diagnostic } from './errors.js';
import { pathSegmentsToRoute } from './file-routes.js';
import { loadModuleExports, walkFiles } from './module-loader.js';
import type { ProjectLayout } from './project.js';

export type { ManifestHttpRoute };

const ROUTE_NAMES = new Set(['route.ts', 'route.tsx', 'route.js', 'route.mjs']);
const STATIC_SEGMENT = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PARAM_SEGMENT = /^\[[a-zA-Z][a-zA-Z0-9]{0,31}\]$/;

export interface DiscoveredApiRouteFile {
  readonly absPath: string;
  /** Project-relative POSIX path (`api/v1/customers/route.ts`). */
  readonly relPath: string;
  /** Public path under the app mount (`/v1/customers`). */
  readonly path: string;
}

export interface LoadedApiRoute {
  readonly file: DiscoveredApiRouteFile;
  readonly route: ManifestHttpRoute;
}

function fail(
  code: string,
  relPath: string,
  message: string,
  error: ErrorCode = 'VALIDATION_FAILED',
): never {
  throw new CompilerError(error, `${relPath}: ${message}`, {
    diagnostics: [diagnostic('error', code, message, { file: relPath })],
  });
}

/** List `api/**\/route.*` files with their derived public paths (no code is loaded). */
export function discoverApiRouteFiles(project: ProjectLayout): readonly DiscoveredApiRouteFile[] {
  const apiRoot = join(project.rootDir, 'api');
  const out: DiscoveredApiRouteFile[] = [];
  const paths = new Map<string, string>();
  for (const abs of walkFiles(apiRoot, (name) => ROUTE_NAMES.has(name))) {
    const relPath = relative(project.rootDir, abs).split(sep).join('/');
    const rel = relative(apiRoot, dirname(abs)).split(sep).join('/');
    const segments = rel === '' || rel === '.' ? [] : rel.split('/');
    for (const seg of segments) {
      if (seg.startsWith('[...') || seg.startsWith('[[')) {
        fail(
          'API_ROUTE_CATCH_ALL',
          relPath,
          `catch-all segment "${seg}" is not supported`,
          'CAPABILITY_UNAVAILABLE',
        );
      }
      if (!STATIC_SEGMENT.test(seg) && !PARAM_SEGMENT.test(seg)) {
        fail(
          'API_ROUTE_SEGMENT',
          relPath,
          `invalid path segment "${seg}" (lowercase letters, digits and '-', or [param])`,
        );
      }
    }
    const path = pathSegmentsToRoute(segments);
    const prior = paths.get(path);
    if (prior !== undefined) {
      fail('API_ROUTE_DUPLICATE_PATH', relPath, `path "${path}" is already served by ${prior}`);
    }
    paths.set(path, relPath);
    out.push({ absPath: abs, relPath, path });
  }
  return out;
}

function asApiRoute(file: DiscoveredApiRouteFile, mod: Record<string, unknown>): ManifestHttpRoute {
  const meta = mod['metadata'];
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
    fail('API_ROUTE_METADATA', file.relPath, 'must export const metadata = { id, version? }');
  }
  const rec = meta as Record<string, unknown>;
  const id = typeof rec['id'] === 'string' ? rec['id'] : '';
  if (id.length === 0) {
    fail('API_ROUTE_METADATA', file.relPath, 'metadata requires a string id');
  }
  const version = typeof rec['version'] === 'string' ? rec['version'] : '1.0.0';

  const methods = HTTP_METHODS.filter((m) => typeof mod[m] === 'function');
  if (methods.length === 0) {
    fail(
      'API_ROUTE_NO_HANDLERS',
      file.relPath,
      `must export at least one HTTP method handler (${HTTP_METHODS.join(', ')})`,
    );
  }

  const directives = parseSourceDirectives(readFileSync(file.absPath, 'utf8'));
  const authMode: AuthMode = directives.authMode ?? 'api-key';

  return {
    id,
    version,
    path: file.path,
    methods,
    authMode,
    relPath: file.relPath,
  };
}

/**
 * Load every discovered API route module and produce manifest HTTP route entries.
 * Modules execute in-process: only call after trust approval (see `extractManifest`).
 */
export async function loadApiRoutes(project: ProjectLayout): Promise<readonly LoadedApiRoute[]> {
  const loaded: LoadedApiRoute[] = [];
  const ids = new Map<string, string>();
  for (const file of discoverApiRouteFiles(project)) {
    const mod = await loadModuleExports(project, file.absPath, file.relPath, 'API_ROUTE_BUNDLE');
    const route = asApiRoute(file, mod);
    const prior = ids.get(route.id);
    if (prior !== undefined) {
      fail(
        'API_ROUTE_DUPLICATE_ID',
        file.relPath,
        `route id "${route.id}" is already used by ${prior}`,
      );
    }
    ids.set(route.id, file.relPath);
    loaded.push({ file, route });
  }
  return loaded;
}
