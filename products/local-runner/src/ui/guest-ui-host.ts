/**
 * Cross-origin guest asset host (ADR-0012).
 * Serves artifact UI SPA files on a distinct loopback origin from the shell.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { PlatformError } from '@meitheal/contracts';
import { errorBody, send } from '../runtime/http-util.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const PATH_RE =
  /^\/apps\/([a-z][a-z0-9-]{0,63})\/([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\/(.*)$/;

export interface GuestArtifactResolver {
  /** Absolute path to the immutable artifact directory for appId@version, or undefined. */
  resolveArtifactDir(appId: string, version: string): string | undefined;
}

export interface GuestUiHostOptions {
  readonly resolver: GuestArtifactResolver;
  /** Shell origins allowed to embed these guests (frame-ancestors). */
  readonly shellOrigins: () => readonly string[];
}

export interface GuestUiHost {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
}

function guestCsp(shellOrigins: readonly string[]): string {
  const ancestors =
    shellOrigins.length === 0 ? "'none'" : shellOrigins.map((o) => o.replace(/\/$/, '')).join(' ');
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'none'",
    // Host pages nest contribution guests in `<Slot>` (same guest origin locally; ADR-0012).
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    // Shell embeds host pages; host pages nest contribution guests (`'self'` locally /
    // same guest origin). Hosted multi-origin parents are a follow-on allowlist.
    `frame-ancestors ${ancestors} 'self'`,
  ].join('; ');
}

/**
 * Map guest URL path under `/apps/:id/:ver/` to an artifact-relative file.
 * `index.html` → `ui/index.html`; `ui.js` → `ui.js`.
 */
function mapGuestPath(rest: string): string | undefined {
  const cleaned = rest.replace(/^\//, '').replace(/\/+$/, '');
  if (cleaned === '' || cleaned === 'index.html') return 'ui/index.html';
  if (cleaned === 'ui.js' || cleaned === 'ui.js.map') return cleaned;
  if (cleaned.startsWith('ui/')) {
    const rel = cleaned.slice(3);
    if (rel === '' || rel.includes('..') || rel.split('/').some((s) => s.startsWith('.'))) {
      return undefined;
    }
    return `ui/${rel}`;
  }
  return undefined;
}

export function createGuestUiHost(options: GuestUiHostOptions): GuestUiHost {
  return {
    handle(req, res, url) {
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('allow', 'GET, HEAD');
          throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
        }
        const m = PATH_RE.exec(url.pathname);
        if (!m) {
          send(res, 404, errorBody('NOT_FOUND', 'Guest asset not found'));
          return true;
        }
        const appId = m[1]!;
        const version = m[2]!;
        const rest = m[3] ?? '';
        const rel = mapGuestPath(rest);
        if (rel === undefined) {
          send(res, 404, errorBody('NOT_FOUND', 'Guest asset not found'));
          return true;
        }
        const artifactDir = options.resolver.resolveArtifactDir(appId, version);
        if (!artifactDir) {
          send(res, 404, errorBody('NOT_FOUND', 'App artifact not found'));
          return true;
        }
        let root: string;
        try {
          root = realpathSync(artifactDir);
        } catch {
          send(res, 404, errorBody('NOT_FOUND', 'App artifact not found'));
          return true;
        }
        const candidate = resolve(root, ...rel.split('/'));
        let real: string;
        try {
          real = realpathSync(candidate);
        } catch {
          send(res, 404, errorBody('NOT_FOUND', 'Guest asset not found'));
          return true;
        }
        if (!real.startsWith(root + sep) || !statSync(real).isFile()) {
          send(res, 404, errorBody('NOT_FOUND', 'Guest asset not found'));
          return true;
        }
        const type = MIME[extname(real).toLowerCase()];
        if (type === undefined) {
          send(res, 404, errorBody('NOT_FOUND', 'Guest asset not found'));
          return true;
        }
        const body = readFileSync(real);
        const isHtml = type.startsWith('text/html');
        const shells = options.shellOrigins();
        res.writeHead(200, {
          'content-type': type,
          'content-length': body.length,
          'x-content-type-options': 'nosniff',
          'cache-control': isHtml ? 'no-store' : 'no-cache',
          'referrer-policy': 'no-referrer',
          // Embeddable from shell origin (different port).
          'cross-origin-resource-policy': 'cross-origin',
          'content-security-policy': guestCsp(shells),
          'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return true;
      } catch (err) {
        if (err instanceof PlatformError) {
          send(res, err.code === 'INVALID_REQUEST' ? 400 : 500, errorBody(err.code, err.message));
          return true;
        }
        send(res, 500, errorBody('INTERNAL', 'Guest host error'));
        return true;
      }
    },
  };
}

export function guestAssetUrl(input: {
  readonly guestOrigin: string;
  readonly appId: string;
  readonly version: string;
  readonly shellOrigin: string;
}): string {
  const base = `${input.guestOrigin.replace(/\/$/, '')}/apps/${input.appId}/${input.version}/index.html`;
  const q = new URLSearchParams({ shellOrigin: input.shellOrigin });
  return `${base}?${q.toString()}`;
}

export function artifactHasGuestUi(artifactDir: string): boolean {
  return (
    existsSync(join(artifactDir, 'ui', 'index.html')) && existsSync(join(artifactDir, 'ui.js'))
  );
}
