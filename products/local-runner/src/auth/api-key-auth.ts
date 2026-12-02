/**
 * Trusted-boundary API key authentication (ADR-0013 §6). The key is resolved to a `service` principal here;
 * request payloads never choose identity. Missing/invalid/revoked/expired keys are indistinguishable
 * (`UNAUTHENTICATED`).
 */

import type { IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import { touchLastUsed, verifyApiKey, type VerifiedApiKey } from '@meitheal/adapter-sqlite';

/** Throttle `last_used_at` writes so hot keys do not write on every request. */
const LAST_USED_MIN_INTERVAL_MS = 60_000;

export function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
  const token = header.slice('Bearer '.length).trim();
  return token.length > 0 && token.length <= 256 ? token : undefined;
}

export type ApiKeyAuthOutcome =
  | { readonly kind: 'ok'; readonly verified: VerifiedApiKey }
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' };

/** Resolve the request's bearer credential. Does not touch `last_used_at` (call {@link markKeyUsed}). */
export function authenticateApiKey(db: DatabaseSync, req: IncomingMessage): ApiKeyAuthOutcome {
  const token = bearerToken(req);
  if (token === undefined) return { kind: 'missing' };
  const verified = verifyApiKey(db, token);
  return verified ? { kind: 'ok', verified } : { kind: 'invalid' };
}

export function markKeyUsed(db: DatabaseSync, keyId: string): void {
  try {
    touchLastUsed(db, keyId, { minIntervalMs: LAST_USED_MIN_INTERVAL_MS });
  } catch {
    /* bookkeeping must never fail a request */
  }
}

export function unauthenticated(): PlatformError {
  return new PlatformError('UNAUTHENTICATED', 'Authentication required');
}

export function denied(): PlatformError {
  return new PlatformError('PERMISSION_DENIED', 'You do not have permission to do this');
}
