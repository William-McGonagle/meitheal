/**
 * UI host: static shell assets + SPA deep-link fallback (ADR-0010).
 * Control-plane APIs are not served here — the public gateway proxies those.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { PlatformError } from '@meitheal/contracts';
import { errorBody, send, sendError } from '../runtime/http-util.js';
import { buildShellCsp } from './shell-routes.js';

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

/** Paths that belong to the control-plane (gateway must proxy these). */
export const CONTROL_PLANE_PREFIXES = ['/api/', '/rpc/', '/auth/', '/_admin/', '/healthz'] as const;

export function isControlPlanePath(pathname: string): boolean {
  if (pathname === '/healthz') return true;
  return CONTROL_PLANE_PREFIXES.some((p) => p !== '/healthz' && pathname.startsWith(p));
}

export interface UiHostOptions {
  readonly shellDir: string | undefined;
  /** HTML entry within shellDir. Default `index.html` (control UI); apps UI uses `apps.html`. */
  readonly indexFile?: string;
  /** Origins allowed in shell `frame-src` for React guests (ADR-0012). */
  readonly guestFrameOrigins?: readonly string[];
}

export interface UiHost {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
}

/**
 * Serve built shell files. Unknown extension-less paths fall back to index.html (SPA deep links).
 */
export function createUiHost(options: UiHostOptions): UiHost {
  const shellRoot = options.shellDir ? realpathSync(options.shellDir) : undefined;
  const indexFile = options.indexFile ?? 'index.html';
  const shellCsp = buildShellCsp(options.guestFrameOrigins ?? []);

  function sendIndex(req: IncomingMessage, res: ServerResponse): boolean {
    if (!shellRoot) {
      send(res, 404, errorBody('NOT_FOUND', 'The shell bundle is not built (run "pnpm build")'));
      return true;
    }
    const indexPath = join(shellRoot, indexFile);
    if (!existsSync(indexPath)) {
      send(res, 404, errorBody('NOT_FOUND', `Shell ${indexFile} missing`));
      return true;
    }
    const body = readFileSync(indexPath);
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': body.length,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
      'content-security-policy': shellCsp,
      'x-frame-options': 'DENY',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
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
    const relative = decoded === '/' ? indexFile : decoded.slice(1);
    if (relative.split('/').some((seg) => seg === '' || seg.startsWith('.'))) {
      // SPA: /_platform/apps etc. — allow non-dot segments only; fall through to index for app routes
      if (relative.split('/').some((seg) => seg.startsWith('.'))) {
        send(res, 404, errorBody('NOT_FOUND', 'Not found'));
        return true;
      }
    }

    const candidate = resolve(shellRoot, relative === '' ? 'index.html' : relative);
    let real: string | undefined;
    try {
      real = realpathSync(candidate);
    } catch {
      real = undefined;
    }
    if (real && real.startsWith(shellRoot + sep) && statSync(real).isFile()) {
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
              'content-security-policy': shellCsp,
              'x-frame-options': 'DENY',
              'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
            }
          : {}),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return true;
    }

    // SPA deep-link fallback: extension-less paths → index.html
    const last = relative.split('/').pop() ?? '';
    if (!last.includes('.')) {
      return sendIndex(req, res);
    }
    send(res, 404, errorBody('NOT_FOUND', 'Not found'));
    return true;
  }

  return {
    handle(req, res, url) {
      try {
        if (isControlPlanePath(url.pathname)) return false;
        return serveStatic(req, res, url.pathname);
      } catch (error) {
        if (res.headersSent) return true;
        if (error instanceof PlatformError) {
          sendError(res, error);
          return true;
        }
        sendError(res, new PlatformError('INTERNAL', 'Internal error'));
        return true;
      }
    },
  };
}
