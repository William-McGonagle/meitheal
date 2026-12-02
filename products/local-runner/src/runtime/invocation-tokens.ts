import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { callerScopeSchema, newId, type CallerScope } from '@meitheal/contracts';

/**
 * Scoped invocation tokens: short-lived bearer credentials for app processes and scripts. They carry a
 * caller scope plus an optional allow-list of function targets, and are signed (HMAC-SHA256) with a secret
 * that exists only in the running runner's memory, so every token dies when the runner stops. They are
 * NOT host/admin credentials: they cannot reach `/_admin/*` or `/auth/*`, only `/rpc/*`.
 * The scope inside is chosen by the trusted issuer (never by the bearer) and re-validated on every use.
 */

export const MAX_TOKEN_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_TOKEN_TTL_MS = 5 * 60 * 1000;
const PREFIX = 'pxi_';

/** `fn.id` exact, or `prefix.*` for everything below a dotted prefix. */
const TARGET_PATTERN = /^[a-z][a-z0-9-]{0,63}(\.[a-z][a-z0-9-]{0,63}){0,7}(\.\*)?$/;

export const tokenClaimsSchema = z
  .object({
    v: z.literal(1),
    jti: z.string().min(8).max(64),
    iat: z.number().int(),
    exp: z.number().int(),
    scope: callerScopeSchema,
    /** When present, the token may invoke only matching function IDs. */
    allow: z.array(z.string().regex(TARGET_PATTERN)).min(1).max(64).optional(),
  })
  .strict();
export type TokenClaims = z.infer<typeof tokenClaimsSchema>;

export function generateTokenKey(): Buffer {
  return randomBytes(32);
}

const sign = (key: Buffer, body: string): Buffer =>
  createHmac('sha256', key).update(`meitheal-invocation-token-v1.${body}`).digest();

export function issueInvocationToken(
  key: Buffer,
  input: {
    scope: CallerScope;
    allow?: string[] | undefined;
    ttlMs?: number | undefined;
    now?: Date;
  },
): { token: string; claims: TokenClaims } {
  const now = input.now ?? new Date();
  const ttl = Math.min(input.ttlMs ?? DEFAULT_TOKEN_TTL_MS, MAX_TOKEN_TTL_MS);
  const claims = tokenClaimsSchema.parse({
    v: 1,
    jti: newId('cor').slice(4),
    iat: now.getTime(),
    exp: now.getTime() + Math.max(1, ttl),
    scope: input.scope,
    ...(input.allow ? { allow: input.allow } : {}),
  });
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return { token: `${PREFIX}${body}.${sign(key, body).toString('base64url')}`, claims };
}

/** Verify signature and expiry. Returns undefined for anything malformed, forged or expired. */
export function verifyInvocationToken(
  key: Buffer,
  token: string,
  now: Date = new Date(),
): TokenClaims | undefined {
  if (!token.startsWith(PREFIX) || token.length > 4096) return undefined;
  const [body, mac, extra] = token.slice(PREFIX.length).split('.');
  if (body === undefined || mac === undefined || extra !== undefined) return undefined;
  const given = Buffer.from(mac, 'base64url');
  const expected = sign(key, body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  const claims = tokenClaimsSchema.safeParse(parsed);
  if (!claims.success) return undefined;
  if (claims.data.exp <= now.getTime() || claims.data.iat > now.getTime() + 60_000)
    return undefined;
  return claims.data;
}

export function targetAllowed(allow: readonly string[] | undefined, functionId: string): boolean {
  if (allow === undefined) return true;
  return allow.some((pattern) =>
    pattern.endsWith('.*') ? functionId.startsWith(pattern.slice(0, -1)) : pattern === functionId,
  );
}
