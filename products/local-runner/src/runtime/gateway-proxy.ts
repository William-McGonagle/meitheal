/**
 * Same-origin gateway proxy: forward control-plane paths to the private control server.
 */

import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { PlatformError } from '@meitheal/contracts';
import { sendError } from './http-util.js';

export interface ProxyToControlOptions {
  readonly controlOrigin: string;
  /** Host header the control-plane expects (public browser host). */
  readonly publicHost: string;
}

/**
 * Pipe an incoming request to the control-plane origin, preserving method/body/cookies.
 */
export function proxyToControlPlane(
  req: IncomingMessage,
  res: ServerResponse,
  options: ProxyToControlOptions,
): void {
  const target = new URL(req.url ?? '/', options.controlOrigin);
  const headers: Record<string, string | string[] | undefined> = { ...req.headers };
  headers['host'] = options.publicHost;
  // Avoid compressing twice / chunking surprises in tests.
  delete headers['accept-encoding'];

  const proxyReq = httpRequest(
    target,
    {
      method: req.method,
      headers: headers as NodeJS.Dict<string | string[]>,
    },
    (proxyRes) => {
      const outHeaders = { ...proxyRes.headers };
      res.writeHead(proxyRes.statusCode ?? 502, outHeaders);
      proxyRes.pipe(res);
    },
  );
  proxyReq.on('error', () => {
    if (!res.headersSent) {
      sendError(res, new PlatformError('INTERNAL', 'Control-plane unreachable'));
    } else {
      res.destroy();
    }
  });
  req.pipe(proxyReq);
}
