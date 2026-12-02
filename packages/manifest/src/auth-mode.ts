/**
 * How a function, page, or HTTP API route authenticates its caller (ADR-0013).
 *
 * - `session`: signed-in workspace member (default; absent means `session`).
 * - `api-key`: control-plane issued API key (never trusted from request payloads).
 * - `none`: public. Declared by the author, enforced by the trusted runner boundary.
 */
export const AUTH_MODES = ['session', 'none', 'api-key'] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export function isAuthMode(value: unknown): value is AuthMode {
  return typeof value === 'string' && (AUTH_MODES as readonly string[]).includes(value);
}
