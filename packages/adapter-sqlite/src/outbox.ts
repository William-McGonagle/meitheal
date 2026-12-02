import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, canonicalize } from '@meitheal/contracts';

export const BUSINESS_DB_FORMAT_VERSION = 1;

const META_DDL = `
CREATE TABLE IF NOT EXISTS _platform_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
`;

const OUTBOX_DDL = `
CREATE TABLE IF NOT EXISTS _platform_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL CHECK (length(event_type) BETWEEN 1 AND 200),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at TEXT NOT NULL CHECK (length(created_at) = 24),
  dispatched_at TEXT CHECK (dispatched_at IS NULL OR length(dispatched_at) = 24)
) STRICT;
CREATE INDEX IF NOT EXISTS _platform_outbox_pending ON _platform_outbox(seq) WHERE dispatched_at IS NULL;
`;

export interface OutboxRow {
  seq: number;
  id: string;
  eventType: string;
  payloadJson: string;
  createdAt: string;
  dispatchedAt: string | null;
}

/**
 * Ensure business-DB platform tables exist (`_platform_meta` format version + `_platform_outbox`).
 * Same-database only: outbox rows are written in the same SQLite transaction as business writes.
 * ATTACH DATABASE is never used (and is rejected by the SQL gateway).
 */
export function ensureBusinessDbMeta(db: DatabaseSync): void {
  db.exec(META_DDL);
  const row = db.prepare(`SELECT value FROM _platform_meta WHERE key = 'format_version'`).get() as
    { value: string } | undefined;
  if (row === undefined) {
    db.prepare(`INSERT INTO _platform_meta (key, value) VALUES ('format_version', ?)`).run(
      String(BUSINESS_DB_FORMAT_VERSION),
    );
  } else {
    const v = Number(row.value);
    if (!Number.isInteger(v) || v > BUSINESS_DB_FORMAT_VERSION) {
      throw new PlatformError('CONFLICT', 'Business database format is newer than this runner', {
        details: { formatVersion: row.value },
      });
    }
    if (v < BUSINESS_DB_FORMAT_VERSION) {
      db.prepare(`UPDATE _platform_meta SET value = ? WHERE key = 'format_version'`).run(
        String(BUSINESS_DB_FORMAT_VERSION),
      );
    }
  }
  db.exec(OUTBOX_DDL);
}

export function insertOutboxEvent(
  db: DatabaseSync,
  options: { eventType: string; payload: unknown; createdAt: string; id?: string },
): { id: string; seq: number } {
  if (
    typeof options.eventType !== 'string' ||
    options.eventType.length < 1 ||
    options.eventType.length > 200
  ) {
    throw new PlatformError('INVALID_REQUEST', 'eventType must be 1-200 characters');
  }
  const id = options.id ?? `evt_${randomBytes(16).toString('hex')}`;
  const payloadJson = canonicalize(options.payload);
  const result = db
    .prepare(
      `INSERT INTO _platform_outbox (id, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(id, options.eventType, payloadJson, options.createdAt);
  return { id, seq: Number(result.lastInsertRowid) };
}

/** Claim the next undispatched outbox rows (for later workers). Does not mark dispatched. */
export function claimOutbox(db: DatabaseSync, limit: number): OutboxRow[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new PlatformError('INVALID_REQUEST', 'limit must be 1-1000');
  }
  const rows = db
    .prepare(
      `SELECT seq, id, event_type, payload_json, created_at, dispatched_at
       FROM _platform_outbox
       WHERE dispatched_at IS NULL
       ORDER BY seq
       LIMIT ?`,
    )
    .all(limit) as Array<{
    seq: number | bigint;
    id: string;
    event_type: string;
    payload_json: string;
    created_at: string;
    dispatched_at: string | null;
  }>;
  return rows.map((r) => ({
    seq: Number(r.seq),
    id: r.id,
    eventType: r.event_type,
    payloadJson: r.payload_json,
    createdAt: r.created_at,
    dispatchedAt: r.dispatched_at,
  }));
}

export function markDispatched(
  db: DatabaseSync,
  ids: readonly string[],
  dispatchedAt: string,
): number {
  if (ids.length === 0) return 0;
  let n = 0;
  const stmt = db.prepare(
    `UPDATE _platform_outbox SET dispatched_at = ?
     WHERE id = ? AND dispatched_at IS NULL`,
  );
  for (const id of ids) {
    const result = stmt.run(dispatchedAt, id);
    n += Number(result.changes);
  }
  return n;
}
