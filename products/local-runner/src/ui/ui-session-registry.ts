/**
 * Runner-owned UI session registry.
 * Identity, release pins, expiry, and per-user/app bounds live here — never in the child.
 */

import { randomBytes } from 'node:crypto';
import { PlatformError, type Digest } from '@meitheal/contracts';
import { DEFAULT_UI_SESSION_TTL_MS, MAX_UI_SESSIONS_PER_USER_APP } from '../exec/exec-ipc.js';
import type { ChildSlotKey } from '../exec/exec-supervisor.js';

export interface UiSessionRecord {
  readonly sessionId: string;
  readonly userId: string;
  readonly appId: string;
  readonly viewId: string;
  readonly installationId: string;
  readonly releaseId: string;
  readonly artifactDigest: Digest;
  readonly appVersion: string;
  readonly childKey: ChildSlotKey;
  readonly createdAt: number;
  expiresAt: number;
  sequence: number;
  closed: boolean;
  /** Serialize actions for this session. */
  queue: Promise<unknown>;
  /** HTTP-level correlation replay cache (identical response, handler not re-run). */
  readonly replays: Map<string, unknown>;
}

export interface UiSessionRegistry {
  create(input: {
    readonly userId: string;
    readonly appId: string;
    readonly viewId: string;
    readonly installationId: string;
    readonly releaseId: string;
    readonly artifactDigest: Digest;
    readonly appVersion: string;
    readonly ttlMs?: number;
    readonly now?: number;
  }): UiSessionRecord;
  getForUser(sessionId: string, userId: string): UiSessionRecord | undefined;
  /** Returns undefined for unknown OR wrong-user (no existence leak). */
  requireForUser(sessionId: string, userId: string): UiSessionRecord;
  markClosed(sessionId: string): UiSessionRecord | undefined;
  listByChildKey(key: ChildSlotKey): readonly UiSessionRecord[];
  sweepExpired(now?: number): readonly UiSessionRecord[];
  runSerialized<T>(session: UiSessionRecord, fn: () => Promise<T>): Promise<T>;
}

function newSessionId(): string {
  return `uis_${randomBytes(16).toString('hex')}`;
}

export function createUiSessionRegistry(options?: {
  readonly maxPerUserApp?: number;
  readonly defaultTtlMs?: number;
}): UiSessionRegistry {
  const sessions = new Map<string, UiSessionRecord>();
  const maxPerUserApp = options?.maxPerUserApp ?? MAX_UI_SESSIONS_PER_USER_APP;
  const defaultTtlMs = options?.defaultTtlMs ?? DEFAULT_UI_SESSION_TTL_MS;

  const countOpen = (userId: string, appId: string): number => {
    let n = 0;
    for (const s of sessions.values()) {
      if (!s.closed && s.userId === userId && s.appId === appId) n += 1;
    }
    return n;
  };

  return {
    create(input) {
      const now = input.now ?? Date.now();
      if (countOpen(input.userId, input.appId) >= maxPerUserApp) {
        throw new PlatformError(
          'RESOURCE_EXHAUSTED',
          'Too many UI sessions for this user and app',
          { retryable: true, details: { limit: maxPerUserApp } },
        );
      }
      const sessionId = newSessionId();
      const ttlMs = input.ttlMs ?? defaultTtlMs;
      const childKey: ChildSlotKey = {
        installationId: input.installationId,
        appVersion: input.appVersion,
        artifactDigest: input.artifactDigest,
      };
      const record: UiSessionRecord = {
        sessionId,
        userId: input.userId,
        appId: input.appId,
        viewId: input.viewId,
        installationId: input.installationId,
        releaseId: input.releaseId,
        artifactDigest: input.artifactDigest,
        appVersion: input.appVersion,
        childKey,
        createdAt: now,
        expiresAt: now + ttlMs,
        sequence: 0,
        closed: false,
        queue: Promise.resolve(),
        replays: new Map(),
      };
      sessions.set(sessionId, record);
      return record;
    },

    getForUser(sessionId, userId) {
      const s = sessions.get(sessionId);
      if (!s || s.closed) return undefined;
      if (s.userId !== userId) return undefined;
      if (Date.now() >= s.expiresAt) {
        s.closed = true;
        return undefined;
      }
      return s;
    },

    requireForUser(sessionId, userId) {
      const s = this.getForUser(sessionId, userId);
      if (!s) {
        // Same denial for missing and other-user — no existence leak.
        throw new PlatformError('NOT_FOUND', 'UI session not found');
      }
      if (Date.now() >= s.expiresAt) {
        s.closed = true;
        throw new PlatformError('DEADLINE_EXCEEDED', 'UI session expired');
      }
      return s;
    },

    markClosed(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return undefined;
      s.closed = true;
      s.replays.clear();
      return s;
    },

    listByChildKey(key) {
      const out: UiSessionRecord[] = [];
      for (const s of sessions.values()) {
        if (
          !s.closed &&
          s.childKey.installationId === key.installationId &&
          s.childKey.appVersion === key.appVersion &&
          s.childKey.artifactDigest === key.artifactDigest
        ) {
          out.push(s);
        }
      }
      return out;
    },

    sweepExpired(now = Date.now()) {
      const closed: UiSessionRecord[] = [];
      for (const s of sessions.values()) {
        if (!s.closed && now >= s.expiresAt) {
          s.closed = true;
          s.replays.clear();
          closed.push(s);
        }
      }
      return closed;
    },

    runSerialized(session, fn) {
      const run = session.queue.then(fn, fn);
      session.queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}
