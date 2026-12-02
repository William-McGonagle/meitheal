import type { IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';
import { PlatformError, toWireError, type ErrorCode } from '@meitheal/contracts';

const STATUS: Record<ErrorCode, number> = {
  INVALID_REQUEST: 400,
  VALIDATION_FAILED: 422,
  UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNSUPPORTED_PROTOCOL: 400,
  CAPABILITY_UNAVAILABLE: 501,
  DEADLINE_EXCEEDED: 504,
  CANCELLED: 499,
  RESOURCE_EXHAUSTED: 429,
  INTERNAL: 500,
};

export const statusFor = (code: ErrorCode): number => STATUS[code];

export function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string | string[]> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(text);
}

export function errorBody(code: ConstructorParameters<typeof PlatformError>[0], message: string) {
  return { ok: false, error: toWireError(new PlatformError(code, message)) };
}

export function sendError(res: ServerResponse, error: PlatformError): void {
  send(res, statusFor(error.code), { ok: false, error: toWireError(error) });
}

export const MAX_JSON_BODY_BYTES = 16 * 1024;

/** Read a bounded `application/json` body. Never trusts Content-Length alone. */
export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<unknown> {
  const type = req.headers['content-type'];
  if (type === undefined || !/^application\/json\s*(;|$)/i.test(type)) {
    throw new PlatformError('INVALID_REQUEST', 'Content-Type must be application/json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) {
      throw new PlatformError('RESOURCE_EXHAUSTED', 'Request body too large', { retryable: false });
    }
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new PlatformError('INVALID_REQUEST', 'Request body is not valid JSON');
  }
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header || header.length > 4096) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    if (!out.has(name)) out.set(name, part.slice(eq + 1).trim());
  }
  return out;
}

/** Validate with a strict schema, mapping failures to VALIDATION_FAILED with bounded issue details. */
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new PlatformError('VALIDATION_FAILED', 'Invalid request body', {
      details: {
        issues: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }
  return result.data;
}
