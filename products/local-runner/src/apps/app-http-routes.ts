/**
 * HTTP API route dispatch under `/api/apps/<appId>/...` (ADR-0013 §5/§6).
 *
 * The runner matches the remaining path against the ACTIVE release's `manifest.httpRoutes`, authenticates
 * at this trusted boundary according to the route's `authMode`, then asks the supervised child to run the
 * compiled `httpRoutes["METHOD /template"]` handler (`http_invoke`). Identity never comes from the request:
 *
 * - `api-key` (route default): `Authorization: Bearer pak_…` → service principal; key must belong to the app
 *   and its scope must list the route id (or `*`).
 * - `session`: browser cookie; non-safe methods also need own Origin + CSRF token; user needs
 *   `function/<routeId>` invoke (route ids share the function slug grammar).
 * - `none`: anonymous; evaluated with installation grants only and audited as an anonymous system call.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import {
  PlatformError,
  callerScopeSchema,
  isJsonValue,
  newId,
  type EnvironmentId,
  type JsonValue,
  type WorkspaceId,
} from '@meitheal/contracts';
import { apiKeyAllowsRoute, getUser, verifyCsrf, type AppRegistry } from '@meitheal/adapter-sqlite';
import type { ManifestHttpRoute } from '@meitheal/manifest';
import type { AuthRoutes } from '../auth/auth-routes.js';
import { authenticateApiKey, denied, markKeyUsed, unauthenticated } from '../auth/api-key-auth.js';
import type { PolicyService } from '../auth/policy-service.js';
import type { FunctionInvoker, ResolvedHttpRoute } from '../functions/functions-invoke.js';
import type { IpcHttpResponse } from '../exec/exec-ipc.js';
import { errorBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';

const MOUNT = /^\/api\/apps\/([a-z][a-z0-9-]{0,63}(?:\.[a-z][a-z0-9-]{0,63}){0,7})(\/.*)$/;
const MAX_REQUEST_BODY_BYTES = 256 * 1024;
const MAX_QUERY_KEYS = 64;
const MAX_QUERY_VALUE = 2048;
const MAX_PARAM_VALUE = 256;
const SAFE_METHODS = new Set(['GET', 'HEAD']);

/** Request headers handed to handlers. Credentials (authorization/cookie/csrf/origin) are never forwarded. */
const REQUEST_HEADER_ALLOW = new Set([
  'accept',
  'accept-language',
  'content-type',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'user-agent',
]);

export interface AppHttpRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  policy: PolicyService;
  registry: AppRegistry;
  invoker: FunctionInvoker;
  resolveInstallationId: (appId: string, version: string) => string | undefined;
  workspaceId: WorkspaceId;
  environmentId: EnvironmentId;
  logger: Logger;
}

export interface AppHttpRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

export interface RouteMatch {
  readonly route: ManifestHttpRoute;
  readonly params: Record<string, string>;
}

export type RouteLookup =
  | { readonly kind: 'match'; readonly match: RouteMatch }
  | { readonly kind: 'method-not-allowed'; readonly allow: readonly string[] }
  | { readonly kind: 'not-found' };

function splitPath(path: string): string[] | undefined {
  const parts = path.split('/').slice(1);
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop(); // one trailing slash
  if (parts.some((p) => p.length === 0)) return undefined; // `//` is never a valid route
  return parts;
}

/**
 * Match `method path` against manifest routes. Static segments beat `:param` segments; a path that matches
 * a route whose methods exclude the request yields `method-not-allowed` (with the union of allowed methods).
 */
export function lookupHttpRoute(
  routes: readonly ManifestHttpRoute[],
  method: string,
  path: string,
): RouteLookup {
  const segments = splitPath(path);
  if (segments === undefined) return { kind: 'not-found' };
  const candidates: Array<{
    route: ManifestHttpRoute;
    params: Record<string, string>;
    statics: number;
  }> = [];
  for (const route of routes) {
    const template = splitPath(route.path);
    if (template === undefined || template.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let statics = 0;
    let ok = true;
    for (let i = 0; i < template.length; i++) {
      const t = template[i]!;
      const s = segments[i]!;
      if (t.startsWith(':')) {
        let decoded: string;
        try {
          decoded = decodeURIComponent(s);
        } catch {
          ok = false;
          break;
        }
        if (decoded.length === 0 || decoded.length > MAX_PARAM_VALUE) {
          ok = false;
          break;
        }
        params[t.slice(1)] = decoded;
      } else if (t === s) {
        statics += 1;
      } else {
        ok = false;
        break;
      }
    }
    if (ok) candidates.push({ route, params, statics });
  }
  if (candidates.length === 0) return { kind: 'not-found' };
  candidates.sort((a, b) => b.statics - a.statics);
  const hit = candidates.find((c) => c.route.methods.includes(method));
  if (hit) return { kind: 'match', match: { route: hit.route, params: hit.params } };
  const allow = [...new Set(candidates.flatMap((c) => c.route.methods))].sort();
  return { kind: 'method-not-allowed', allow };
}

function parseQuery(url: URL): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = Object.create(null) as Record<
    string,
    string | string[]
  >;
  let keys = 0;
  for (const [key, value] of url.searchParams) {
    if (key === '__proto__' || key.length > 128 || value.length > MAX_QUERY_VALUE) {
      throw new PlatformError('INVALID_REQUEST', 'Invalid query string');
    }
    const prior = out[key];
    if (prior === undefined) {
      if (++keys > MAX_QUERY_KEYS)
        throw new PlatformError('INVALID_REQUEST', 'Too many query keys');
      out[key] = value;
    } else if (Array.isArray(prior)) {
      if (prior.length >= 32) throw new PlatformError('INVALID_REQUEST', 'Too many query values');
      prior.push(value);
    } else {
      out[key] = [prior, value];
    }
  }
  return { ...out };
}

function filterHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const key = name.toLowerCase();
    if (typeof value !== 'string' || value.length > 1024) continue;
    if (key === 'x-csrf-token') continue;
    if (REQUEST_HEADER_ALLOW.has(key) || /^x-[a-z0-9-]{1,64}$/.test(key)) out[key] = value;
  }
  return out;
}

async function readBody(req: IncomingMessage): Promise<JsonValue> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_REQUEST_BODY_BYTES) {
      throw new PlatformError('RESOURCE_EXHAUSTED', 'Request body too large', { retryable: false });
    }
    chunks.push(buf);
  }
  if (size === 0) return null;
  const text = Buffer.concat(chunks).toString('utf8');
  const type = (req.headers['content-type'] ?? '').toLowerCase();
  if (/^application\/json\s*(;|$)/.test(type)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PlatformError('INVALID_REQUEST', 'Request body is not valid JSON');
    }
    if (!isJsonValue(parsed))
      throw new PlatformError('INVALID_REQUEST', 'Request body is not JSON');
    return parsed;
  }
  if (/^text\/plain\s*(;|$)/.test(type)) return text;
  throw new PlatformError('INVALID_REQUEST', 'Content-Type must be application/json or text/plain');
}

const CSP = "default-src 'none'; sandbox";

function sendRouteResponse(
  res: ServerResponse,
  method: string,
  out: IpcHttpResponse,
  correlationId: string,
): void {
  const headers: Record<string, string> = {
    'cache-control': 'no-store',
    ...out.headers,
    'x-content-type-options': 'nosniff',
    'content-security-policy': CSP,
    'x-correlation-id': correlationId,
  };
  const noBody = method === 'HEAD' || out.status === 204 || out.status === 304;
  const contentType = headers['content-type'];
  let payload = '';
  if (!noBody && out.body !== undefined) {
    const textual = contentType !== undefined && /^text\//i.test(contentType);
    if (typeof out.body === 'string' && (textual || contentType === undefined)) {
      payload = out.body;
      headers['content-type'] ??= 'text/plain; charset=utf-8';
    } else {
      payload = JSON.stringify(out.body);
      if (contentType === undefined || textual) {
        headers['content-type'] = 'application/json; charset=utf-8';
      }
    }
  }
  if (!noBody && out.body === undefined) delete headers['content-type'];
  headers['content-length'] = String(Buffer.byteLength(payload));
  res.writeHead(out.status, headers);
  res.end(noBody ? undefined : payload);
}

export function createAppHttpRoutes(options: AppHttpRoutesOptions): AppHttpRoutes {
  const { db, auth, policy, registry, invoker, logger } = options;

  const audit = (entry: {
    actorKind: 'service' | 'user' | 'system';
    actorId: string | null;
    action: string;
    resource: string;
    outcome: 'success' | 'denied' | 'failure';
    correlationId: string;
    details: Record<string, unknown>;
  }): void => {
    try {
      db.prepare(
        `INSERT INTO audit_records (at, actor_kind, actor_id, action, resource, outcome, correlation_id, details_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        new Date().toISOString(),
        entry.actorKind,
        entry.actorId,
        entry.action,
        entry.resource.slice(0, 256),
        entry.outcome,
        entry.correlationId,
        JSON.stringify(entry.details),
      );
    } catch {
      logger.log('warn', 'app.http.audit-failed', { action: entry.action });
    }
  };

  /** Resolve the active pin for an app, or undefined when it is not installed/active (default deny). */
  function resolveApp(appId: string):
    | {
        pin: { version: string; artifactDigest: ResolvedHttpRoute['artifactDigest'] };
        releaseId: string;
        installationId: string;
        routes: readonly ManifestHttpRoute[];
        requires: ResolvedHttpRoute['requires'];
      }
    | undefined {
    const release = registry.getActiveRelease();
    const pin = release?.apps.find((a) => a.appId === appId && a.status === 'active');
    if (!release || !pin) return undefined;
    const published = registry.getVersion(appId, pin.version);
    if (!published) return undefined;
    const installationId = options.resolveInstallationId(appId, pin.version);
    if (!installationId) return undefined;
    return {
      pin: { version: pin.version, artifactDigest: pin.artifactDigest },
      releaseId: release.releaseId,
      installationId,
      routes: published.manifest.httpRoutes ?? [],
      requires: published.manifest.requires,
    };
  }

  async function handleRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    appId: string,
    path: string,
  ): Promise<boolean> {
    const method = (req.method ?? 'GET').toUpperCase();
    const correlationId = newId('cor');
    const app = resolveApp(appId);
    if (!app) throw new PlatformError('NOT_FOUND', 'Not found');
    const lookup = lookupHttpRoute(app.routes, method, path);
    if (lookup.kind === 'not-found') throw new PlatformError('NOT_FOUND', 'Not found');
    if (lookup.kind === 'method-not-allowed') {
      send(res, 405, errorBody('INVALID_REQUEST', 'Method not allowed'), {
        allow: lookup.allow.join(', '),
      });
      return true;
    }
    const { route, params } = lookup.match;
    const resource = `app/${appId}${route.path}`;
    const baseDetails = { method, route: route.id, authMode: route.authMode, appId };

    let actor: { kind: 'user' | 'service' | 'system'; id?: string };
    let anonymous = false;
    let keyId: string | undefined;

    switch (route.authMode) {
      case 'api-key': {
        const outcome = authenticateApiKey(db, req);
        if (outcome.kind === 'missing') throw unauthenticated();
        if (outcome.kind === 'invalid') {
          audit({
            actorKind: 'system',
            actorId: null,
            action: 'app.http.denied',
            resource,
            outcome: 'denied',
            correlationId,
            details: { ...baseDetails, reason: 'invalid_key' },
          });
          throw unauthenticated();
        }
        const { record, principal } = outcome.verified;
        if (record.appId !== appId || !apiKeyAllowsRoute(record.scopes, route.id)) {
          audit({
            actorKind: 'service',
            actorId: principal.id,
            action: 'app.http.denied',
            resource,
            outcome: 'denied',
            correlationId,
            details: { ...baseDetails, reason: 'scope', keyId: record.id },
          });
          throw denied();
        }
        markKeyUsed(db, record.id);
        keyId = record.id;
        actor = { kind: 'service', id: principal.id };
        break;
      }
      case 'session': {
        const session = auth.authenticate(req);
        const sessionToken = auth.sessionToken(req);
        if (!session || !sessionToken) throw unauthenticated();
        if (!SAFE_METHODS.has(method)) {
          auth.requireOwnOrigin(req);
          const csrf = req.headers['x-csrf-token'];
          if (!verifyCsrf(sessionToken, typeof csrf === 'string' ? csrf : undefined)) {
            throw new PlatformError('PERMISSION_DENIED', 'Missing or invalid CSRF token');
          }
        }
        const user = getUser(db, session.user.id);
        if (!user || user.disabledAt !== null) throw new PlatformError('NOT_FOUND', 'Unknown user');
        policy.require({ userId: user.id, roles: user.roles }, `function/${route.id}`, 'invoke');
        actor = { kind: 'user', id: user.id };
        break;
      }
      case 'none': {
        anonymous = true;
        actor = { kind: 'system' };
        break;
      }
      default:
        // Unknown modes are never reachable (manifest validation) — fail closed regardless.
        throw denied();
    }

    const body = await readBody(req);
    const caller = callerScopeSchema.parse({
      workspaceId: options.workspaceId,
      environmentId: options.environmentId,
      actor: actor.kind === 'system' ? { kind: 'system' } : { kind: actor.kind, id: actor.id },
      installationId: app.installationId,
      releaseId: app.releaseId,
      depth: 0,
    });
    const resolved: ResolvedHttpRoute = {
      routeId: route.id,
      routeVersion: route.version,
      routeKey: `${method} ${route.path}`,
      appId,
      appVersion: app.pin.version,
      installationId: app.installationId,
      artifactDigest: app.pin.artifactDigest,
      releaseId: app.releaseId,
      requires: app.requires,
    };
    const auditActor = {
      actorKind: actor.kind,
      actorId: actor.kind === 'system' ? null : (actor.id ?? null),
    } as const;
    const action = anonymous ? 'app.http.anonymous' : 'app.http.invoke';
    try {
      const out = await invoker.invokeHttpRoute({
        caller,
        ...(anonymous ? { anonymous: true } : {}),
        route: resolved,
        request: {
          method,
          path,
          params,
          query: parseQuery(url),
          headers: filterHeaders(req),
          body,
        },
        correlationId,
      });
      audit({
        ...auditActor,
        action,
        resource,
        outcome: out.status < 500 ? 'success' : 'failure',
        correlationId,
        details: { ...baseDetails, status: out.status, ...(keyId ? { keyId } : {}) },
      });
      sendRouteResponse(res, method, out, correlationId);
      return true;
    } catch (err) {
      const pe =
        err instanceof PlatformError ? err : new PlatformError('INTERNAL', 'Internal error');
      audit({
        ...auditActor,
        action,
        resource,
        outcome:
          pe.code === 'PERMISSION_DENIED' || pe.code === 'UNAUTHENTICATED' ? 'denied' : 'failure',
        correlationId,
        details: { ...baseDetails, code: pe.code, ...(keyId ? { keyId } : {}) },
      });
      throw err;
    }
  }

  return {
    async handle(req, res, url) {
      const m = MOUNT.exec(url.pathname);
      if (!m) return false;
      const appId = m[1]!;
      const path = m[2]!;
      try {
        return await handleRoute(req, res, url, appId, path);
      } catch (err) {
        const pe =
          err instanceof PlatformError ? err : new PlatformError('INTERNAL', 'Internal error');
        logger.log('warn', 'app.http', { code: pe.code, appId, path });
        if (!res.headersSent) sendError(res, pe);
        return true;
      }
    },
  };
}
