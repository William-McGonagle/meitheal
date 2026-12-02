import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, newId, type UserId } from '@meitheal/contracts';
import { transaction } from './driver.js';

/**
 * LOCAL identity: users and sessions of one workspace, stored in the control database.
 * This is deliberately NOT an account system: there are no passwords, no external providers and no hosted
 * accounts. A browser session starts only from a single-use exchange code that the trusted local CLI mints
 * through the runner's admin channel. Only SHA-256 hashes of high-entropy tokens are stored.
 */

export const PERSONA_ROLES = ['owner', 'developer', 'member', 'viewer'] as const;
export type PersonaRole = (typeof PERSONA_ROLES)[number];

export const EXCHANGE_CODE_TTL_MS = 60_000;
export const SESSION_ABSOLUTE_TTL_MS = 8 * 60 * 60 * 1000;
export const SESSION_IDLE_TTL_MS = 60 * 60 * 1000;

export interface Clock {
  now(): Date;
}
const systemClock: Clock = { now: () => new Date() };
const iso = (d: Date): string => d.toISOString(); // always 24 chars: YYYY-MM-DDTHH:mm:ss.sssZ

export interface LocalUser {
  id: UserId;
  displayName: string;
  roles: PersonaRole[];
  createdAt: string;
  disabledAt: string | null;
}

export interface SessionActor {
  sessionId: string;
  user: LocalUser;
}

const hash = (secret: string): string => createHash('sha256').update(secret).digest('hex');
const token = (prefix: string): string => `${prefix}_${randomBytes(32).toString('base64url')}`;

/**
 * CSRF token for a session, derived from the session token with HMAC-SHA256. Stateless: a page reload can
 * fetch it again over an authenticated same-origin GET (cross-origin pages cannot read that response), and
 * it is useless without the HttpOnly session cookie.
 */
export function csrfTokenFor(sessionToken: string): string {
  return `pxf_${createHmac('sha256', sessionToken).update('platform-csrf-v1').digest('base64url')}`;
}

function audit(
  db: DatabaseSync,
  at: Date,
  action: string,
  outcome: 'success' | 'denied' | 'failure',
  actorId: string | null,
  resource: string | null,
  details?: Record<string, unknown>,
): void {
  db.prepare(
    `INSERT INTO audit_records (at, actor_kind, actor_id, action, resource, outcome, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    iso(at),
    actorId === null ? 'system' : 'user',
    actorId,
    action,
    resource,
    outcome,
    details ? JSON.stringify(details) : null,
  );
}

interface UserRow {
  id: string;
  display_name: string;
  created_at: string;
  disabled_at: string | null;
}

function loadUser(db: DatabaseSync, row: UserRow): LocalUser {
  const roles = db
    .prepare(
      `SELECT r.name AS name FROM role_assignments a JOIN roles r ON r.id = a.role_id
       WHERE a.user_id = ? ORDER BY r.name`,
    )
    .all(row.id) as Array<{ name: PersonaRole }>;
  return {
    id: row.id as UserId,
    displayName: row.display_name,
    roles: roles.map((r) => r.name),
    createdAt: row.created_at,
    disabledAt: row.disabled_at,
  };
}

export function getUser(db: DatabaseSync, id: string): LocalUser | undefined {
  const row = db
    .prepare('SELECT id, display_name, created_at, disabled_at FROM users WHERE id = ?')
    .get(id) as UserRow | undefined;
  return row ? loadUser(db, row) : undefined;
}

export function listUsers(db: DatabaseSync): LocalUser[] {
  const rows = db
    .prepare(
      'SELECT id, display_name, created_at, disabled_at FROM users ORDER BY created_at, rowid',
    )
    .all() as unknown as UserRow[];
  return rows.map((row) => loadUser(db, row));
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function validateDisplayName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 200 || hasControlChars(trimmed)) {
    throw new PlatformError('INVALID_REQUEST', 'displayName must be 1-200 printable characters');
  }
  return trimmed;
}

/**
 * Ensure the workspace has its single local owner. Idempotent: returns the existing owner if present.
 * The owner has no credential of its own; it is reachable only through the CLI exchange.
 */
export function bootstrapOwner(
  db: DatabaseSync,
  options: { displayName: string; clock?: Clock },
): { user: LocalUser; created: boolean } {
  const clock = options.clock ?? systemClock;
  return transaction(db, () => {
    const existing = db
      .prepare(
        `SELECT u.id, u.display_name, u.created_at, u.disabled_at FROM users u
         JOIN role_assignments a ON a.user_id = u.id WHERE a.role_id = 'role_owner' LIMIT 1`,
      )
      .get() as UserRow | undefined;
    if (existing) return { user: loadUser(db, existing), created: false };
    const at = iso(clock.now());
    const id = newId('usr');
    db.prepare('INSERT INTO users (id, display_name, created_at) VALUES (?, ?, ?)').run(
      id,
      validateDisplayName(options.displayName),
      at,
    );
    db.prepare(
      `INSERT INTO role_assignments (user_id, role_id, assigned_at) VALUES (?, 'role_owner', ?)`,
    ).run(id, at);
    audit(db, clock.now(), 'identity.owner.bootstrap', 'success', null, id);
    return { user: getUser(db, id) as LocalUser, created: true };
  });
}

/** Create a local persona. There is exactly one owner (created by bootstrap), so `owner` is refused here. */
export function createPersona(
  db: DatabaseSync,
  options: { displayName: string; role: Exclude<PersonaRole, 'owner'>; clock?: Clock },
): LocalUser {
  const clock = options.clock ?? systemClock;
  const requested: string = options.role;
  if (!PERSONA_ROLES.includes(requested as PersonaRole) || requested === 'owner') {
    throw new PlatformError('INVALID_REQUEST', 'role must be one of developer, member, viewer');
  }
  return transaction(db, () => {
    const at = iso(clock.now());
    const id = newId('usr');
    db.prepare('INSERT INTO users (id, display_name, created_at) VALUES (?, ?, ?)').run(
      id,
      validateDisplayName(options.displayName),
      at,
    );
    db.prepare(
      `INSERT INTO role_assignments (user_id, role_id, assigned_at)
       SELECT ?, id, ? FROM roles WHERE name = ?`,
    ).run(id, at, options.role);
    audit(db, clock.now(), 'identity.persona.create', 'success', null, id, { role: options.role });
    return getUser(db, id) as LocalUser;
  });
}

/** Disable a user and revoke all of its sessions and unconsumed exchange codes. The owner cannot be disabled. */
export function disableUser(db: DatabaseSync, userId: string, clock: Clock = systemClock): void {
  transaction(db, () => {
    const user = getUser(db, userId);
    if (!user) throw new PlatformError('NOT_FOUND', 'Unknown user');
    if (user.roles.includes('owner')) {
      throw new PlatformError('PERMISSION_DENIED', 'The workspace owner cannot be disabled');
    }
    const at = iso(clock.now());
    db.prepare('UPDATE users SET disabled_at = COALESCE(disabled_at, ?) WHERE id = ?').run(
      at,
      userId,
    );
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(
      at,
      userId,
    );
    audit(db, clock.now(), 'identity.user.disable', 'success', null, userId);
  });
}

/** Mint a single-use, short-lived exchange code for `userId`. The code is returned once; only its hash is kept. */
export function issueExchangeCode(
  db: DatabaseSync,
  options: { userId: string; ttlMs?: number; clock?: Clock },
): { code: string; expiresAt: string } {
  const clock = options.clock ?? systemClock;
  return transaction(db, () => {
    const user = getUser(db, options.userId);
    if (!user || user.disabledAt !== null) {
      throw new PlatformError('NOT_FOUND', 'Unknown or disabled user');
    }
    const now = clock.now();
    const code = token('pxc');
    const expiresAt = iso(new Date(now.getTime() + (options.ttlMs ?? EXCHANGE_CODE_TTL_MS)));
    db.prepare(
      `INSERT INTO sessions (id, user_id, kind, token_hash, created_at, expires_at)
       VALUES (?, ?, 'cli-exchange', ?, ?, ?)`,
    ).run(`ses_${randomBytes(12).toString('hex')}`, user.id, hash(code), iso(now), expiresAt);
    audit(db, now, 'identity.exchange.issue', 'success', null, user.id);
    return { code, expiresAt };
  });
}

export interface RedeemedSession {
  sessionToken: string;
  csrfToken: string;
  expiresAt: string;
  user: LocalUser;
}

/**
 * Redeem an exchange code for a browser session. The code is consumed atomically: a second redemption,
 * an expired code or a revoked/disabled user all fail with the same generic error (no oracle).
 */
export function redeemExchangeCode(
  db: DatabaseSync,
  code: string,
  options: { clock?: Clock; absoluteTtlMs?: number } = {},
): RedeemedSession {
  const clock = options.clock ?? systemClock;
  const denied = (): never => {
    throw new PlatformError('UNAUTHENTICATED', 'Invalid, expired or already used exchange code');
  };
  if (typeof code !== 'string' || code.length < 20 || code.length > 200) return denied();
  const result = transaction(db, () => {
    const now = clock.now();
    const nowIso = iso(now);
    const row = db
      .prepare(
        `SELECT id, user_id FROM sessions
         WHERE token_hash = ? AND kind = 'cli-exchange' AND consumed_at IS NULL AND revoked_at IS NULL
           AND expires_at > ?`,
      )
      .get(hash(code), nowIso) as { id: string; user_id: string } | undefined;
    if (!row) return undefined;
    const user = getUser(db, row.user_id);
    if (!user || user.disabledAt !== null) return undefined;
    db.prepare('UPDATE sessions SET consumed_at = ? WHERE id = ?').run(nowIso, row.id);
    const sessionToken = token('pxs');
    const expiresAt = iso(
      new Date(now.getTime() + (options.absoluteTtlMs ?? SESSION_ABSOLUTE_TTL_MS)),
    );
    db.prepare(
      `INSERT INTO sessions (id, user_id, kind, token_hash, created_at, expires_at, last_used_at)
       VALUES (?, ?, 'browser', ?, ?, ?, ?)`,
    ).run(
      `ses_${randomBytes(12).toString('hex')}`,
      user.id,
      hash(sessionToken),
      nowIso,
      expiresAt,
      nowIso,
    );
    audit(db, now, 'identity.session.create', 'success', user.id, user.id);
    return { sessionToken, csrfToken: csrfTokenFor(sessionToken), expiresAt, user };
  });
  return result ?? denied();
}

/** Resolve a browser session token to its actor. Enforces absolute and idle expiry, revocation and disabling. */
export function authenticateSession(
  db: DatabaseSync,
  sessionToken: string | undefined,
  options: { clock?: Clock; idleTtlMs?: number } = {},
): SessionActor | undefined {
  if (!sessionToken || sessionToken.length < 20 || sessionToken.length > 200) return undefined;
  const clock = options.clock ?? systemClock;
  const now = clock.now();
  const row = db
    .prepare(
      `SELECT id, user_id, expires_at, last_used_at, created_at FROM sessions
       WHERE token_hash = ? AND kind = 'browser' AND revoked_at IS NULL`,
    )
    .get(hash(sessionToken)) as
    | {
        id: string;
        user_id: string;
        expires_at: string;
        last_used_at: string | null;
        created_at: string;
      }
    | undefined;
  if (!row) return undefined;
  const nowIso = iso(now);
  const idleCutoff = iso(new Date(now.getTime() - (options.idleTtlMs ?? SESSION_IDLE_TTL_MS)));
  if (row.expires_at <= nowIso || (row.last_used_at ?? row.created_at) <= idleCutoff)
    return undefined;
  const user = getUser(db, row.user_id);
  if (!user || user.disabledAt !== null) return undefined;
  db.prepare('UPDATE sessions SET last_used_at = ? WHERE id = ?').run(nowIso, row.id);
  return { sessionId: row.id, user };
}

/** Constant-time CSRF check against the token derived from an already-authenticated session token. */
export function verifyCsrf(sessionToken: string, csrfToken: string | undefined): boolean {
  if (!csrfToken || csrfToken.length > 200) return false;
  const expected = Buffer.from(csrfTokenFor(sessionToken));
  const given = Buffer.from(csrfToken);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function revokeSession(
  db: DatabaseSync,
  sessionId: string,
  clock: Clock = systemClock,
): void {
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(
    iso(clock.now()),
    sessionId,
  );
}
