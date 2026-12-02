import { request } from 'node:http';

/** Minimal loopback HTTP helper for testkit (real runner, never a fake transport). */
export type TestkitJson = unknown;

export interface TestkitHttpRes {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: TestkitJson;
}

export function testkitHttpCall(
  port: number,
  method: string,
  path: string,
  options: { headers?: Record<string, string> | undefined; body?: unknown; raw?: string } = {},
): Promise<TestkitHttpRes> {
  const payload =
    options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const headers: Record<string, string> = { host: `127.0.0.1:${port}`, ...options.headers };
  if (payload !== undefined) {
    headers['content-length'] = String(Buffer.byteLength(payload));
    headers['content-type'] ??= 'application/json';
  }
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => {
        text += c.toString();
      });
      res.on('end', () => {
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}
