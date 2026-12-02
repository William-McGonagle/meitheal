/**
 * Control-plane persistence for Phase 12 events, jobs, and schedules.
 * Business outbox rows live in each logical DB (`outbox.ts`); deliveries/leases live here.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, canonicalize, type JsonValue } from '@meitheal/contracts';
import { transaction } from './driver.js';
import type { Clock } from './identity.js';

const systemClock: Clock = { now: () => new Date() };
const iso = (d: Date): string => d.toISOString();

export const MAX_EVENT_PAYLOAD_BYTES = 65_536;
export const DEFAULT_MAX_ATTEMPTS = 8;
export const DEFAULT_LEASE_MS = 60_000;
export const DEFAULT_JOB_CONCURRENCY_PER_APP = 4;

export type DeliveryStatus = 'pending' | 'leased' | 'delivered' | 'dead_lettered' | 'skipped';
export type DeliverySource = 'outbox' | 'emit' | 'publish-test' | 'replay';
export type JobStatus =
  'pending' | 'leased' | 'completed' | 'failed' | 'cancelled' | 'dead_lettered';
export type MissedFirePolicy = 'skip' | 'fire-once' | 'catch-up';
export type OverlapPolicy = 'skip' | 'queue';
export type ScheduleStatus = 'active' | 'paused' | 'deleted';

export interface EventDeliveryRow {
  readonly id: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly eventVersion: string;
  readonly payloadJson: string;
  readonly payloadDigest: string;
  readonly partitionKey: string | null;
  readonly producerInstallationId: string | null;
  readonly producerAppId: string | null;
  readonly correlationId: string | null;
  readonly causationId: string | null;
  readonly source: DeliverySource;
  readonly sourceDatabaseId: string | null;
  readonly outboxSeq: number | null;
  readonly subscriberInstallationId: string;
  readonly subscriberAppId: string;
  readonly handlerFunctionId: string;
  readonly handlerFunctionVersion: string;
  readonly pinnedEventVersion: string;
  readonly status: DeliveryStatus;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly nextAttemptAt: string;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deliveredAt: string | null;
}

export interface DeadLetterRow {
  readonly id: string;
  readonly deliveryId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly eventVersion: string;
  readonly payloadJson: string;
  readonly subscriberInstallationId: string;
  readonly handlerFunctionId: string;
  readonly reason: string;
  readonly failureJson: string | null;
  readonly createdAt: string;
  readonly replayedAt: string | null;
}

export interface JobRow {
  readonly id: string;
  readonly installationId: string;
  readonly appId: string;
  readonly handlerFunctionId: string;
  readonly handlerFunctionVersion: string;
  readonly payloadJson: string;
  readonly dedupeKey: string | null;
  readonly status: JobStatus;
  readonly runAt: string;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly concurrencyKey: string | null;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly nextAttemptAt: string;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly cancelledAt: string | null;
}

export interface ScheduleRow {
  readonly id: string;
  readonly installationId: string;
  readonly appId: string;
  readonly name: string;
  readonly expression: string;
  readonly timezone: string;
  readonly handlerFunctionId: string;
  readonly handlerFunctionVersion: string;
  readonly payloadJson: string;
  readonly missedFirePolicy: MissedFirePolicy;
  readonly catchUpLimit: number;
  readonly overlapPolicy: OverlapPolicy;
  readonly status: ScheduleStatus;
  readonly nextFireAt: string | null;
  readonly lastFireAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ScheduleFireRow {
  readonly id: string;
  readonly scheduleId: string;
  readonly scheduledAt: string;
  readonly recordedAt: string;
  readonly jobId: string | null;
  readonly status: 'recorded' | 'enqueued' | 'skipped';
}

function newRowId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

function assertPayload(payload: unknown): string {
  const json = canonicalize(payload);
  if (Buffer.byteLength(json, 'utf8') > MAX_EVENT_PAYLOAD_BYTES) {
    throw new PlatformError('RESOURCE_EXHAUSTED', 'Event/job payload exceeds size bound', {
      details: { limit: MAX_EVENT_PAYLOAD_BYTES },
    });
  }
  return json;
}

function payloadDigestOf(payloadJson: string): string {
  return `sha256:${createHash('sha256').update(payloadJson, 'utf8').digest('hex')}`;
}

function mapDelivery(r: Record<string, unknown>): EventDeliveryRow {
  return {
    id: String(r['id']),
    eventId: String(r['event_id']),
    eventType: String(r['event_type']),
    eventVersion: String(r['event_version']),
    payloadJson: String(r['payload_json']),
    payloadDigest: String(r['payload_digest']),
    partitionKey: r['partition_key'] == null ? null : String(r['partition_key']),
    producerInstallationId:
      r['producer_installation_id'] == null ? null : String(r['producer_installation_id']),
    producerAppId: r['producer_app_id'] == null ? null : String(r['producer_app_id']),
    correlationId: r['correlation_id'] == null ? null : String(r['correlation_id']),
    causationId: r['causation_id'] == null ? null : String(r['causation_id']),
    source: String(r['source']) as DeliverySource,
    sourceDatabaseId: r['source_database_id'] == null ? null : String(r['source_database_id']),
    outboxSeq: r['outbox_seq'] == null ? null : Number(r['outbox_seq']),
    subscriberInstallationId: String(r['subscriber_installation_id']),
    subscriberAppId: String(r['subscriber_app_id']),
    handlerFunctionId: String(r['handler_function_id']),
    handlerFunctionVersion: String(r['handler_function_version']),
    pinnedEventVersion: String(r['pinned_event_version']),
    status: String(r['status']) as DeliveryStatus,
    attemptCount: Number(r['attempt_count']),
    maxAttempts: Number(r['max_attempts']),
    leaseOwner: r['lease_owner'] == null ? null : String(r['lease_owner']),
    leaseExpiresAt: r['lease_expires_at'] == null ? null : String(r['lease_expires_at']),
    nextAttemptAt: String(r['next_attempt_at']),
    lastError: r['last_error'] == null ? null : String(r['last_error']),
    createdAt: String(r['created_at']),
    updatedAt: String(r['updated_at']),
    deliveredAt: r['delivered_at'] == null ? null : String(r['delivered_at']),
  };
}

function mapDeadLetter(r: Record<string, unknown>): DeadLetterRow {
  return {
    id: String(r['id']),
    deliveryId: String(r['delivery_id']),
    eventId: String(r['event_id']),
    eventType: String(r['event_type']),
    eventVersion: String(r['event_version']),
    payloadJson: String(r['payload_json']),
    subscriberInstallationId: String(r['subscriber_installation_id']),
    handlerFunctionId: String(r['handler_function_id']),
    reason: String(r['reason']),
    failureJson: r['failure_json'] == null ? null : String(r['failure_json']),
    createdAt: String(r['created_at']),
    replayedAt: r['replayed_at'] == null ? null : String(r['replayed_at']),
  };
}

function mapJob(r: Record<string, unknown>): JobRow {
  return {
    id: String(r['id']),
    installationId: String(r['installation_id']),
    appId: String(r['app_id']),
    handlerFunctionId: String(r['handler_function_id']),
    handlerFunctionVersion: String(r['handler_function_version']),
    payloadJson: String(r['payload_json']),
    dedupeKey: r['dedupe_key'] == null ? null : String(r['dedupe_key']),
    status: String(r['status']) as JobStatus,
    runAt: String(r['run_at']),
    attemptCount: Number(r['attempt_count']),
    maxAttempts: Number(r['max_attempts']),
    concurrencyKey: r['concurrency_key'] == null ? null : String(r['concurrency_key']),
    leaseOwner: r['lease_owner'] == null ? null : String(r['lease_owner']),
    leaseExpiresAt: r['lease_expires_at'] == null ? null : String(r['lease_expires_at']),
    nextAttemptAt: String(r['next_attempt_at']),
    lastError: r['last_error'] == null ? null : String(r['last_error']),
    createdAt: String(r['created_at']),
    updatedAt: String(r['updated_at']),
    completedAt: r['completed_at'] == null ? null : String(r['completed_at']),
    cancelledAt: r['cancelled_at'] == null ? null : String(r['cancelled_at']),
  };
}

function mapSchedule(r: Record<string, unknown>): ScheduleRow {
  return {
    id: String(r['id']),
    installationId: String(r['installation_id']),
    appId: String(r['app_id']),
    name: String(r['name']),
    expression: String(r['expression']),
    timezone: String(r['timezone']),
    handlerFunctionId: String(r['handler_function_id']),
    handlerFunctionVersion: String(r['handler_function_version']),
    payloadJson: String(r['payload_json']),
    missedFirePolicy: String(r['missed_fire_policy']) as MissedFirePolicy,
    catchUpLimit: Number(r['catch_up_limit']),
    overlapPolicy: String(r['overlap_policy']) as OverlapPolicy,
    status: String(r['status']) as ScheduleStatus,
    nextFireAt: r['next_fire_at'] == null ? null : String(r['next_fire_at']),
    lastFireAt: r['last_fire_at'] == null ? null : String(r['last_fire_at']),
    createdAt: String(r['created_at']),
    updatedAt: String(r['updated_at']),
  };
}

function mapFire(r: Record<string, unknown>): ScheduleFireRow {
  return {
    id: String(r['id']),
    scheduleId: String(r['schedule_id']),
    scheduledAt: String(r['scheduled_at']),
    recordedAt: String(r['recorded_at']),
    jobId: r['job_id'] == null ? null : String(r['job_id']),
    status: String(r['status']) as ScheduleFireRow['status'],
  };
}

export interface InsertDeliveryInput {
  readonly eventId: string;
  readonly eventType: string;
  readonly eventVersion: string;
  readonly payload: unknown;
  readonly partitionKey?: string | null;
  readonly producerInstallationId?: string | null;
  readonly producerAppId?: string | null;
  readonly correlationId?: string | null;
  readonly causationId?: string | null;
  readonly source: DeliverySource;
  readonly sourceDatabaseId?: string | null;
  readonly outboxSeq?: number | null;
  readonly subscriberInstallationId: string;
  readonly subscriberAppId: string;
  readonly handlerFunctionId: string;
  readonly handlerFunctionVersion: string;
  readonly pinnedEventVersion: string;
  readonly maxAttempts?: number;
  /** When versions are incompatible, insert already dead-lettered. */
  readonly initialStatus?: 'pending' | 'dead_lettered' | 'skipped';
  readonly deadLetterReason?: string;
}

export interface EnqueueJobInput {
  readonly installationId: string;
  readonly appId: string;
  readonly handlerFunctionId: string;
  readonly handlerFunctionVersion: string;
  readonly payload: unknown;
  readonly dedupeKey?: string | null;
  readonly runAt?: string;
  readonly maxAttempts?: number;
  readonly concurrencyKey?: string | null;
  readonly id?: string;
}

export interface CreateScheduleInput {
  readonly installationId: string;
  readonly appId: string;
  readonly name: string;
  readonly expression: string;
  readonly timezone: string;
  readonly handlerFunctionId: string;
  readonly handlerFunctionVersion: string;
  readonly payload?: unknown;
  readonly missedFirePolicy?: MissedFirePolicy;
  readonly catchUpLimit?: number;
  readonly overlapPolicy?: OverlapPolicy;
  readonly nextFireAt: string | null;
}

export interface EventsJobsSchedulesStore {
  insertDeliveries(inputs: readonly InsertDeliveryInput[]): EventDeliveryRow[];
  listDeliveries(filter?: {
    status?: DeliveryStatus;
    eventId?: string;
    limit?: number;
  }): EventDeliveryRow[];
  claimDeliveries(options: {
    owner: string;
    limit: number;
    leaseMs?: number;
    now?: Date;
  }): EventDeliveryRow[];
  markDelivered(id: string, now?: Date): void;
  markDeliveryFailure(options: {
    id: string;
    error: string;
    nextAttemptAt: string;
    deadLetter?: { reason: string; failure?: unknown };
    now?: Date;
  }): EventDeliveryRow;
  listDeadLetters(limit?: number): DeadLetterRow[];
  getDeadLetter(id: string): DeadLetterRow | undefined;
  markDeadLetterReplayed(id: string, now?: Date): void;
  enqueueJob(input: EnqueueJobInput): JobRow;
  getJob(id: string): JobRow | undefined;
  listJobs(filter?: { status?: JobStatus; appId?: string; limit?: number }): JobRow[];
  cancelJob(id: string, now?: Date): JobRow;
  /** Re-queue a dead-lettered/failed job as pending (idempotent retry). */
  retryJob(id: string, now?: Date): JobRow;
  claimJobs(options: {
    owner: string;
    limit: number;
    leaseMs?: number;
    now?: Date;
    maxInFlightPerApp?: number;
  }): JobRow[];
  markJobCompleted(id: string, now?: Date): void;
  markJobFailure(options: {
    id: string;
    error: string;
    nextAttemptAt: string;
    outcome: 'failure' | 'ambiguous';
    deadLetter?: boolean;
    now?: Date;
  }): JobRow;
  countInFlightJobs(appId: string): number;
  createSchedule(input: CreateScheduleInput): ScheduleRow;
  listSchedules(filter?: { status?: ScheduleStatus; limit?: number }): ScheduleRow[];
  getSchedule(id: string): ScheduleRow | undefined;
  updateScheduleStatus(id: string, status: ScheduleStatus, now?: Date): ScheduleRow;
  deleteSchedule(id: string, now?: Date): ScheduleRow;
  updateScheduleNextFire(
    id: string,
    nextFireAt: string | null,
    lastFireAt?: string,
    now?: Date,
  ): void;
  listDueSchedules(now: Date, limit?: number): ScheduleRow[];
  recordFire(options: { scheduleId: string; scheduledAt: string; fireId: string; now?: Date }): {
    fire: ScheduleFireRow;
    created: boolean;
  };
  completeFireEnqueue(fireId: string, jobId: string, now?: Date): void;
  listFires(scheduleId: string, limit?: number): ScheduleFireRow[];
  getFire(fireId: string): ScheduleFireRow | undefined;
}

export function createEventsJobsSchedulesStore(
  db: DatabaseSync,
  clock: Clock = systemClock,
): EventsJobsSchedulesStore {
  const nowIso = (d?: Date): string => iso(d ?? clock.now());

  return {
    insertDeliveries(inputs) {
      if (inputs.length === 0) return [];
      return transaction(db, () => {
        const out: EventDeliveryRow[] = [];
        const insert = db.prepare(
          `INSERT OR IGNORE INTO event_deliveries (
            id, event_id, event_type, event_version, payload_json, payload_digest,
            partition_key, producer_installation_id, producer_app_id, correlation_id, causation_id,
            source, source_database_id, outbox_seq,
            subscriber_installation_id, subscriber_app_id, handler_function_id, handler_function_version,
            pinned_event_version, status, attempt_count, max_attempts,
            lease_owner, lease_expires_at, next_attempt_at, last_error, created_at, updated_at, delivered_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, ?, ?, ?, ?, NULL)`,
        );
        const deadInsert = db.prepare(
          `INSERT INTO dead_letters (
            id, delivery_id, event_id, event_type, event_version, payload_json,
            subscriber_installation_id, handler_function_id, reason, failure_json, created_at, replayed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
        );
        for (const input of inputs) {
          const payloadJson = assertPayload(input.payload);
          const digest = payloadDigestOf(payloadJson);
          const id = newRowId('edl');
          const at = nowIso();
          const status = input.initialStatus ?? 'pending';
          const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
          const result = insert.run(
            id,
            input.eventId,
            input.eventType,
            input.eventVersion,
            payloadJson,
            digest,
            input.partitionKey ?? null,
            input.producerInstallationId ?? null,
            input.producerAppId ?? null,
            input.correlationId ?? null,
            input.causationId ?? null,
            input.source,
            input.sourceDatabaseId ?? null,
            input.outboxSeq ?? null,
            input.subscriberInstallationId,
            input.subscriberAppId,
            input.handlerFunctionId,
            input.handlerFunctionVersion,
            input.pinnedEventVersion,
            status,
            maxAttempts,
            at,
            input.deadLetterReason ?? null,
            at,
            at,
          );
          if (Number(result.changes) === 0) {
            const existing = db
              .prepare(
                `SELECT * FROM event_deliveries WHERE event_id = ? AND subscriber_installation_id = ?`,
              )
              .get(input.eventId, input.subscriberInstallationId) as
              Record<string, unknown> | undefined;
            if (existing) out.push(mapDelivery(existing));
            continue;
          }
          if (status === 'dead_lettered') {
            deadInsert.run(
              newRowId('dl'),
              id,
              input.eventId,
              input.eventType,
              input.eventVersion,
              payloadJson,
              input.subscriberInstallationId,
              input.handlerFunctionId,
              input.deadLetterReason ?? 'incompatible_version',
              at,
            );
          }
          const row = db.prepare(`SELECT * FROM event_deliveries WHERE id = ?`).get(id) as Record<
            string,
            unknown
          >;
          out.push(mapDelivery(row));
        }
        return out;
      });
    },

    listDeliveries(filter = {}) {
      const limit = filter.limit ?? 100;
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (filter.status) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      if (filter.eventId) {
        clauses.push('event_id = ?');
        params.push(filter.eventId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      params.push(limit);
      const rows = db
        .prepare(
          `SELECT * FROM event_deliveries ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(...params) as Record<string, unknown>[];
      return rows.map(mapDelivery);
    },

    claimDeliveries(options) {
      const now = options.now ?? clock.now();
      const at = iso(now);
      const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
      const expires = iso(new Date(now.getTime() + leaseMs));
      const limit = Math.min(Math.max(1, options.limit), 100);
      return transaction(db, () => {
        // Reclaim expired leases.
        db.prepare(
          `UPDATE event_deliveries
           SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
        ).run(at, at);

        const candidates = db
          .prepare(
            `SELECT * FROM event_deliveries
             WHERE status = 'pending' AND next_attempt_at <= ?
             ORDER BY
               CASE WHEN partition_key IS NULL THEN 1 ELSE 0 END,
               partition_key ASC,
               created_at ASC,
               rowid ASC
             LIMIT ?`,
          )
          .all(at, limit * 4) as Record<string, unknown>[];

        // Enforce per-partition ordering: skip a partition if an earlier delivery is still leased.
        const leasedPartitions = new Set(
          (
            db
              .prepare(
                `SELECT DISTINCT partition_key FROM event_deliveries
                 WHERE status = 'leased' AND partition_key IS NOT NULL`,
              )
              .all() as Array<{ partition_key: string }>
          ).map((r) => r.partition_key),
        );

        const claimed: EventDeliveryRow[] = [];
        const seenPartition = new Set<string>();
        for (const raw of candidates) {
          if (claimed.length >= limit) break;
          const row = mapDelivery(raw);
          if (row.partitionKey) {
            if (leasedPartitions.has(row.partitionKey)) continue;
            if (seenPartition.has(row.partitionKey)) continue;
            seenPartition.add(row.partitionKey);
          }
          const result = db
            .prepare(
              `UPDATE event_deliveries
               SET status = 'leased', lease_owner = ?, lease_expires_at = ?,
                   attempt_count = attempt_count + 1, updated_at = ?
               WHERE id = ? AND status = 'pending'`,
            )
            .run(options.owner, expires, at, row.id);
          if (Number(result.changes) === 1) {
            const refreshed = db
              .prepare(`SELECT * FROM event_deliveries WHERE id = ?`)
              .get(row.id) as Record<string, unknown>;
            claimed.push(mapDelivery(refreshed));
            if (row.partitionKey) leasedPartitions.add(row.partitionKey);
          }
        }
        return claimed;
      });
    },

    markDelivered(id, now) {
      const at = nowIso(now);
      const result = db
        .prepare(
          `UPDATE event_deliveries
           SET status = 'delivered', delivered_at = ?, lease_owner = NULL, lease_expires_at = NULL,
               last_error = NULL, updated_at = ?
           WHERE id = ? AND status = 'leased'`,
        )
        .run(at, at, id);
      if (Number(result.changes) !== 1) {
        throw new PlatformError('CONFLICT', 'Delivery is not leased for completion', {
          details: { id },
        });
      }
    },

    markDeliveryFailure(options) {
      const at = nowIso(options.now);
      return transaction(db, () => {
        const current = db
          .prepare(`SELECT * FROM event_deliveries WHERE id = ?`)
          .get(options.id) as Record<string, unknown> | undefined;
        if (!current) throw new PlatformError('NOT_FOUND', 'Delivery not found');
        const row = mapDelivery(current);
        // Only the current lease holder may record a failure. A row that was already delivered,
        // dead-lettered or re-pended (lease reclaimed) must not be resurrected by a stale caller.
        if (row.status !== 'leased') return row;
        if (options.deadLetter) {
          db.prepare(
            `UPDATE event_deliveries
             SET status = 'dead_lettered', lease_owner = NULL, lease_expires_at = NULL,
                 last_error = ?, updated_at = ?
             WHERE id = ?`,
          ).run(options.error.slice(0, 2000), at, options.id);
          db.prepare(
            `INSERT INTO dead_letters (
              id, delivery_id, event_id, event_type, event_version, payload_json,
              subscriber_installation_id, handler_function_id, reason, failure_json, created_at, replayed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          ).run(
            newRowId('dl'),
            options.id,
            row.eventId,
            row.eventType,
            row.eventVersion,
            row.payloadJson,
            row.subscriberInstallationId,
            row.handlerFunctionId,
            options.deadLetter.reason.slice(0, 200),
            options.deadLetter.failure === undefined
              ? null
              : canonicalize(options.deadLetter.failure).slice(0, 8192),
            at,
          );
        } else {
          db.prepare(
            `UPDATE event_deliveries
             SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL,
                 next_attempt_at = ?, last_error = ?, updated_at = ?
             WHERE id = ?`,
          ).run(options.nextAttemptAt, options.error.slice(0, 2000), at, options.id);
        }
        const refreshed = db
          .prepare(`SELECT * FROM event_deliveries WHERE id = ?`)
          .get(options.id) as Record<string, unknown>;
        return mapDelivery(refreshed);
      });
    },

    listDeadLetters(limit = 100) {
      const rows = db
        .prepare(`SELECT * FROM dead_letters ORDER BY created_at DESC LIMIT ?`)
        .all(limit) as Record<string, unknown>[];
      return rows.map(mapDeadLetter);
    },

    getDeadLetter(id) {
      const row = db.prepare(`SELECT * FROM dead_letters WHERE id = ?`).get(id) as
        Record<string, unknown> | undefined;
      return row ? mapDeadLetter(row) : undefined;
    },

    markDeadLetterReplayed(id, now) {
      const at = nowIso(now);
      const result = db
        .prepare(`UPDATE dead_letters SET replayed_at = ? WHERE id = ? AND replayed_at IS NULL`)
        .run(at, id);
      if (Number(result.changes) !== 1) {
        throw new PlatformError('CONFLICT', 'Dead letter missing or already replayed', {
          details: { id },
        });
      }
    },

    enqueueJob(input) {
      const at = nowIso();
      const runAt = input.runAt ?? at;
      const payloadJson = assertPayload(input.payload);
      const id = input.id ?? newRowId('job');
      try {
        db.prepare(
          `INSERT INTO jobs (
            id, installation_id, app_id, handler_function_id, handler_function_version,
            payload_json, dedupe_key, status, run_at, attempt_count, max_attempts, concurrency_key,
            lease_owner, lease_expires_at, next_attempt_at, last_error, created_at, updated_at,
            completed_at, cancelled_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?, NULL, NULL, ?, NULL, ?, ?, NULL, NULL)`,
        ).run(
          id,
          input.installationId,
          input.appId,
          input.handlerFunctionId,
          input.handlerFunctionVersion,
          payloadJson,
          input.dedupeKey ?? null,
          runAt,
          input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
          input.concurrencyKey ?? input.appId,
          runAt,
          at,
          at,
        );
      } catch (err) {
        if (input.dedupeKey) {
          const existing = db
            .prepare(
              `SELECT * FROM jobs WHERE installation_id = ? AND dedupe_key = ?
               AND status NOT IN ('cancelled')`,
            )
            .get(input.installationId, input.dedupeKey) as Record<string, unknown> | undefined;
          if (existing) return mapJob(existing);
        }
        throw err instanceof PlatformError
          ? err
          : new PlatformError('CONFLICT', 'Failed to enqueue job', { cause: err });
      }
      const row = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as Record<string, unknown>;
      return mapJob(row);
    },

    getJob(id) {
      const row = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as
        Record<string, unknown> | undefined;
      return row ? mapJob(row) : undefined;
    },

    listJobs(filter = {}) {
      const limit = filter.limit ?? 100;
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (filter.status) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      if (filter.appId) {
        clauses.push('app_id = ?');
        params.push(filter.appId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      params.push(limit);
      const rows = db
        .prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...params) as Record<string, unknown>[];
      return rows.map(mapJob);
    },

    cancelJob(id, now) {
      const at = nowIso(now);
      const result = db
        .prepare(
          `UPDATE jobs
           SET status = 'cancelled', cancelled_at = ?, lease_owner = NULL, lease_expires_at = NULL,
               updated_at = ?
           WHERE id = ? AND status IN ('pending', 'leased')`,
        )
        .run(at, at, id);
      if (Number(result.changes) !== 1) {
        throw new PlatformError('CONFLICT', 'Job cannot be cancelled', { details: { id } });
      }
      return mapJob(
        db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as Record<string, unknown>,
      );
    },

    retryJob(id, now) {
      const at = nowIso(now);
      const existing = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as
        Record<string, unknown> | undefined;
      if (!existing) throw new PlatformError('NOT_FOUND', 'Job not found');
      const mapped = mapJob(existing);
      if (mapped.status !== 'dead_lettered' && mapped.status !== 'failed') {
        throw new PlatformError('CONFLICT', 'Only failed or dead-lettered jobs can be retried', {
          details: { id, status: mapped.status },
        });
      }
      db.prepare(
        `UPDATE jobs
         SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL,
             next_attempt_at = ?, run_at = ?, last_error = NULL, updated_at = ?,
             completed_at = NULL, cancelled_at = NULL
         WHERE id = ?`,
      ).run(at, at, at, id);
      return mapJob(
        db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as Record<string, unknown>,
      );
    },

    claimJobs(options) {
      const now = options.now ?? clock.now();
      const at = iso(now);
      const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
      const expires = iso(new Date(now.getTime() + leaseMs));
      const limit = Math.min(Math.max(1, options.limit), 100);
      const maxPerApp = options.maxInFlightPerApp ?? DEFAULT_JOB_CONCURRENCY_PER_APP;
      return transaction(db, () => {
        db.prepare(
          `UPDATE jobs
           SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
        ).run(at, at);

        const candidates = db
          .prepare(
            `SELECT * FROM jobs
             WHERE status = 'pending' AND run_at <= ? AND next_attempt_at <= ?
             ORDER BY run_at ASC, created_at ASC
             LIMIT ?`,
          )
          .all(at, at, limit * 4) as Record<string, unknown>[];

        const inFlight = new Map<string, number>();
        for (const r of db
          .prepare(`SELECT app_id, COUNT(*) AS c FROM jobs WHERE status = 'leased' GROUP BY app_id`)
          .all() as Array<{ app_id: string; c: number | bigint }>) {
          inFlight.set(r.app_id, Number(r.c));
        }

        const claimed: JobRow[] = [];
        for (const raw of candidates) {
          if (claimed.length >= limit) break;
          const row = mapJob(raw);
          const current = inFlight.get(row.appId) ?? 0;
          if (current >= maxPerApp) continue;
          const result = db
            .prepare(
              `UPDATE jobs
               SET status = 'leased', lease_owner = ?, lease_expires_at = ?,
                   attempt_count = attempt_count + 1, updated_at = ?
               WHERE id = ? AND status = 'pending'`,
            )
            .run(options.owner, expires, at, row.id);
          if (Number(result.changes) === 1) {
            const attemptId = newRowId('jat');
            db.prepare(
              `INSERT INTO job_attempts (id, job_id, attempt_number, started_at, finished_at, outcome, error_json)
               VALUES (?, ?, ?, ?, NULL, NULL, NULL)`,
            ).run(attemptId, row.id, row.attemptCount + 1, at);
            const refreshed = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(row.id) as Record<
              string,
              unknown
            >;
            claimed.push(mapJob(refreshed));
            inFlight.set(row.appId, current + 1);
          }
        }
        return claimed;
      });
    },

    markJobCompleted(id, now) {
      const at = nowIso(now);
      transaction(db, () => {
        const job = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as
          Record<string, unknown> | undefined;
        if (!job) throw new PlatformError('NOT_FOUND', 'Job not found');
        const mapped = mapJob(job);
        const result = db
          .prepare(
            `UPDATE jobs
             SET status = 'completed', completed_at = ?, lease_owner = NULL, lease_expires_at = NULL,
                 last_error = NULL, updated_at = ?
             WHERE id = ? AND status = 'leased'`,
          )
          .run(at, at, id);
        if (Number(result.changes) !== 1) {
          throw new PlatformError('CONFLICT', 'Job is not leased for completion');
        }
        db.prepare(
          `UPDATE job_attempts
           SET finished_at = ?, outcome = 'success'
           WHERE job_id = ? AND attempt_number = ? AND finished_at IS NULL`,
        ).run(at, id, mapped.attemptCount);
      });
    },

    markJobFailure(options) {
      const at = nowIso(options.now);
      return transaction(db, () => {
        const job = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(options.id) as
          Record<string, unknown> | undefined;
        if (!job) throw new PlatformError('NOT_FOUND', 'Job not found');
        const mapped = mapJob(job);
        // A job cancelled (or already finished) while its handler was running stays that way.
        if (mapped.status !== 'leased') return mapped;
        const terminal = options.deadLetter === true || options.outcome === 'ambiguous';
        db.prepare(
          `UPDATE jobs
           SET status = ?, lease_owner = NULL, lease_expires_at = NULL,
               next_attempt_at = ?, last_error = ?, updated_at = ?
           WHERE id = ?`,
        ).run(
          terminal ? (options.outcome === 'ambiguous' ? 'failed' : 'dead_lettered') : 'pending',
          options.nextAttemptAt,
          options.error.slice(0, 2000),
          at,
          options.id,
        );
        db.prepare(
          `UPDATE job_attempts
           SET finished_at = ?, outcome = ?, error_json = ?
           WHERE job_id = ? AND attempt_number = ? AND finished_at IS NULL`,
        ).run(
          at,
          options.outcome,
          canonicalize({ message: options.error }).slice(0, 8192),
          options.id,
          mapped.attemptCount,
        );
        return mapJob(
          db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(options.id) as Record<string, unknown>,
        );
      });
    },

    countInFlightJobs(appId) {
      const row = db
        .prepare(`SELECT COUNT(*) AS c FROM jobs WHERE app_id = ? AND status = 'leased'`)
        .get(appId) as { c: number | bigint };
      return Number(row.c);
    },

    createSchedule(input) {
      const at = nowIso();
      const id = newRowId('sch');
      const payloadJson = assertPayload(input.payload ?? {});
      db.prepare(
        `INSERT INTO schedules (
          id, installation_id, app_id, name, expression, timezone,
          handler_function_id, handler_function_version, payload_json,
          missed_fire_policy, catch_up_limit, overlap_policy, status,
          next_fire_at, last_fire_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?, ?)`,
      ).run(
        id,
        input.installationId,
        input.appId,
        input.name,
        input.expression,
        input.timezone,
        input.handlerFunctionId,
        input.handlerFunctionVersion,
        payloadJson,
        input.missedFirePolicy ?? 'skip',
        input.catchUpLimit ?? 10,
        input.overlapPolicy ?? 'skip',
        input.nextFireAt,
        at,
        at,
      );
      return mapSchedule(
        db.prepare(`SELECT * FROM schedules WHERE id = ?`).get(id) as Record<string, unknown>,
      );
    },

    listSchedules(filter = {}) {
      const limit = filter.limit ?? 100;
      if (filter.status) {
        return (
          db
            .prepare(`SELECT * FROM schedules WHERE status = ? ORDER BY created_at DESC LIMIT ?`)
            .all(filter.status, limit) as Record<string, unknown>[]
        ).map(mapSchedule);
      }
      return (
        db
          .prepare(
            `SELECT * FROM schedules WHERE status <> 'deleted' ORDER BY created_at DESC LIMIT ?`,
          )
          .all(limit) as Record<string, unknown>[]
      ).map(mapSchedule);
    },

    getSchedule(id) {
      const row = db.prepare(`SELECT * FROM schedules WHERE id = ?`).get(id) as
        Record<string, unknown> | undefined;
      return row ? mapSchedule(row) : undefined;
    },

    updateScheduleStatus(id, status, now) {
      const at = nowIso(now);
      const result = db
        .prepare(
          `UPDATE schedules SET status = ?, updated_at = ? WHERE id = ? AND status <> 'deleted'`,
        )
        .run(status, at, id);
      if (Number(result.changes) !== 1) {
        throw new PlatformError('NOT_FOUND', 'Schedule not found');
      }
      return mapSchedule(
        db.prepare(`SELECT * FROM schedules WHERE id = ?`).get(id) as Record<string, unknown>,
      );
    },

    deleteSchedule(id, now) {
      return this.updateScheduleStatus(id, 'deleted', now);
    },

    updateScheduleNextFire(id, nextFireAt, lastFireAt, now) {
      const at = nowIso(now);
      if (lastFireAt !== undefined) {
        db.prepare(
          `UPDATE schedules SET next_fire_at = ?, last_fire_at = ?, updated_at = ? WHERE id = ?`,
        ).run(nextFireAt, lastFireAt, at, id);
      } else {
        db.prepare(`UPDATE schedules SET next_fire_at = ?, updated_at = ? WHERE id = ?`).run(
          nextFireAt,
          at,
          id,
        );
      }
    },

    listDueSchedules(now, limit = 50) {
      const at = iso(now);
      return (
        db
          .prepare(
            `SELECT * FROM schedules
             WHERE status = 'active' AND next_fire_at IS NOT NULL AND next_fire_at <= ?
             ORDER BY next_fire_at ASC LIMIT ?`,
          )
          .all(at, limit) as Record<string, unknown>[]
      ).map(mapSchedule);
    },

    recordFire(options) {
      const at = nowIso(options.now);
      try {
        db.prepare(
          `INSERT INTO schedule_fires (id, schedule_id, scheduled_at, recorded_at, job_id, status)
           VALUES (?, ?, ?, ?, NULL, 'recorded')`,
        ).run(options.fireId, options.scheduleId, options.scheduledAt, at);
        return {
          fire: mapFire(
            db.prepare(`SELECT * FROM schedule_fires WHERE id = ?`).get(options.fireId) as Record<
              string,
              unknown
            >,
          ),
          created: true,
        };
      } catch {
        const existing = db
          .prepare(`SELECT * FROM schedule_fires WHERE id = ?`)
          .get(options.fireId) as Record<string, unknown> | undefined;
        if (existing) return { fire: mapFire(existing), created: false };
        const byKey = db
          .prepare(`SELECT * FROM schedule_fires WHERE schedule_id = ? AND scheduled_at = ?`)
          .get(options.scheduleId, options.scheduledAt) as Record<string, unknown> | undefined;
        if (byKey) return { fire: mapFire(byKey), created: false };
        throw new PlatformError('CONFLICT', 'Failed to record schedule fire');
      }
    },

    completeFireEnqueue(fireId, jobId, now) {
      const at = nowIso(now);
      const result = db
        .prepare(
          `UPDATE schedule_fires SET status = 'enqueued', job_id = ?, recorded_at = COALESCE(recorded_at, ?)
           WHERE id = ? AND status IN ('recorded', 'enqueued')`,
        )
        .run(jobId, at, fireId);
      if (Number(result.changes) !== 1) {
        throw new PlatformError('CONFLICT', 'Schedule fire missing for enqueue');
      }
    },

    listFires(scheduleId, limit = 100) {
      return (
        db
          .prepare(
            `SELECT * FROM schedule_fires WHERE schedule_id = ? ORDER BY scheduled_at DESC LIMIT ?`,
          )
          .all(scheduleId, limit) as Record<string, unknown>[]
      ).map(mapFire);
    },

    getFire(fireId) {
      const row = db.prepare(`SELECT * FROM schedule_fires WHERE id = ?`).get(fireId) as
        Record<string, unknown> | undefined;
      return row ? mapFire(row) : undefined;
    },
  };
}

/** Deterministic fire id: schedule + scheduled instant. */
export function scheduleFireId(scheduleId: string, scheduledAt: string): string {
  const h = createHash('sha256').update(`${scheduleId}|${scheduledAt}`, 'utf8').digest('hex');
  return `sfire_${h.slice(0, 24)}`;
}

export function parseJsonPayload(payloadJson: string): JsonValue {
  return JSON.parse(payloadJson) as JsonValue;
}
