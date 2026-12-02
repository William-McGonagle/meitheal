import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { PlatformError, wireErrorSchema } from '@meitheal/contracts';
import { adminKeyPath, type WorkspacePaths } from '@meitheal/adapter-local';
import { waitForRunner } from './control.js';
import { LOOPBACK_HOST } from './runner.js';

function notRunning(): PlatformError {
  return new PlatformError(
    'CONFLICT',
    'No runner is active for this workspace. Start one with "platform start".',
    { details: { reason: 'runner-not-running' } },
  );
}

/**
 * Call the runner's CLI-only admin channel. The runner's identity is verified through its health endpoint
 * first, and the per-run admin key is read from the owner-only file the runner writes while it is up.
 */
export async function adminCall<T>(
  paths: WorkspacePaths,
  workspaceId: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  options?: { timeoutMs?: number },
): Promise<T> {
  const verified = await waitForRunner(paths, workspaceId, 1500);
  if (!verified?.info.port) throw notRunning();
  let key: string;
  try {
    key = readFileSync(adminKeyPath(paths), 'utf8').trim();
  } catch {
    throw notRunning();
  }
  const port = verified.info.port;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const timeoutMs = options?.timeoutMs ?? 10_000;

  const { status, text } = await new Promise<{ status: number; text: string }>(
    (resolve, reject) => {
      const req = request(
        {
          host: LOOPBACK_HOST,
          port,
          path,
          method,
          timeout: timeoutMs,
          headers: {
            host: `${LOOPBACK_HOST}:${port}`,
            authorization: `Bearer ${key}`,
            ...(payload === undefined
              ? {}
              : {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                }),
          },
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            if (data.length < 1_000_000) data += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text: data }));
        },
      );
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', (error) =>
        reject(new PlatformError('INTERNAL', 'Runner request failed', { cause: error })),
      );
      if (payload !== undefined) req.write(payload);
      req.end();
    },
  );

  let parsed: { ok?: boolean; data?: T; error?: unknown };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new PlatformError('INTERNAL', `Runner returned an unreadable response (HTTP ${status})`);
  }
  if (parsed.ok === true) return parsed.data as T;
  const wire = wireErrorSchema.safeParse(parsed.error);
  throw wire.success
    ? PlatformError.fromWire(wire.data)
    : new PlatformError('INTERNAL', `Runner request failed (HTTP ${status})`);
}
