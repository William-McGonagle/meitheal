/**
 * Phase 12 events / jobs / schedules service.
 *
 * Delivery guarantees:
 * - At-least-once to each active subscriber (handler may see duplicates; use event id
 *   as the durable function idempotency key for logical once).
 * - Ordering per partition_key within a subscriber (no parallel leases on same key).
 * - NOT guaranteed: exactly-once external effects, delivery while the runner is stopped,
 *   cross-partition ordering, or delivery to uninstalled/disabled apps (new fan-out omits them;
 *   already-queued deliveries remain until completed/dead-lettered — retain policy).
 *
 * Retention: a delivery is retained (queryable) until delivered or dead-lettered; delivered rows and
 * dead letters are NOT pruned automatically in v1 (operator-visible, explicit replay only).
 *
 * Bounds: at most MAX_FANOUT_PER_EVENT subscribers per event; the causation chain of events emitted
 * from handlers is capped at MAX_EVENT_CHAIN_DEPTH (the runner sets causation from the running
 * delivery, a handler cannot omit it).
 *
 * Jobs: at-least-once with lease recovery; an ordinary handler exception is retried with backoff, only
 * `idempotency_ambiguous` is terminal. Cancel marks the row cancelled; it does NOT abort an
 * in-flight handler (no cooperative cancel) and a late result never resurrects the row.
 *
 * Schedules (run ONLY while the runner process runs; nothing executes while the machine/runner is off):
 * missed-run policy `skip` (drop missed occurrences, fire only on-time ones), `fire-once` (one fire for
 * the oldest due occurrence), `catch-up` (oldest-first, bounded by catchUpLimit, remainder dropped).
 * Each occurrence has a deterministic key (schedule id + instant) so a crash cannot double-fire it.
 *
 * Emit paths:
 * - Same-DB transactional outbox: writes go through `_platform_outbox` in the business DB
 *   (atomic with the data write); the dispatcher relays into control-plane deliveries.
 * - `ctx.events.emit` without an open DB write: control-plane fan-out only (not atomic with
 *   business data — document honestly; prefer outbox when mutating).
 */

import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, isJsonValue, newId, type JsonValue } from '@meitheal/contracts';
import {
  createEventsJobsSchedulesStore,
  listLogicalDatabases,
  parseJsonPayload,
  scheduleFireId,
  type AppRegistry,
  type BusinessDatabaseManager,
  type Clock,
  type EventsJobsSchedulesStore,
  type InsertDeliveryInput,
} from '@meitheal/adapter-sqlite';
import { computeBackoffMs, type RandomSource, systemRandom } from './events-backoff.js';
import { createEventContractsRegistry, type EventContractsRegistry } from './events-contracts.js';
import { createSubscriptionsResolver, type SubscriptionsResolver } from './events-subscriptions.js';
import { assertEventPayload } from './events-validate.js';
import {
  formatFireInstant,
  nextFireAfter,
  parseScheduleExpression,
  planScheduleFires,
} from './events-cron.js';
import type { FunctionInvoker } from '../functions/functions-invoke.js';
import type { Logger } from '../runtime/logger.js';

const systemClock: Clock = { now: () => new Date() };

/** Max subscribers a single event may fan out to. */
export const MAX_FANOUT_PER_EVENT = 64;
/** Max causation depth: an event with no causation is depth 0; emits deeper than this are refused. */
export const MAX_EVENT_CHAIN_DEPTH = 8;

export function assertFanOutBound(subscriberCount: number): void {
  if (subscriberCount > MAX_FANOUT_PER_EVENT) {
    throw new PlatformError(
      'RESOURCE_EXHAUSTED',
      `Event fan-out exceeds the bound of ${MAX_FANOUT_PER_EVENT} subscribers`,
      { details: { limit: MAX_FANOUT_PER_EVENT, subscribers: subscriberCount } },
    );
  }
}

export interface ControllableClockFixture extends Clock {
  advance(ms: number): Date;
  set(date: Date): Date;
}

export function createControllableClockFixture(start = new Date(0)): ControllableClockFixture {
  let current = start;
  return {
    now: () => new Date(current.getTime()),
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
      return this.now();
    },
    set(date: Date) {
      current = new Date(date.getTime());
      return this.now();
    },
  };
}

/** Test-only knobs applied by `startRunner({ testMode: true, eventsTestHooks })`. */
export interface EventsTestHooks {
  readonly clock?: Clock;
  readonly random?: RandomSource;
  readonly leaseMs?: number;
  readonly pollIntervalMs?: number;
  /** `false` = do not start the background loop; the test drives `events.tickOnce()`. */
  readonly autoStart?: boolean;
}

export interface EmitEventInput {
  readonly eventType: string;
  readonly payload: unknown;
  readonly version?: string;
  readonly partitionKey?: string;
  readonly correlationId?: string;
  readonly causationId?: string;
  readonly producerInstallationId?: string;
  readonly producerAppId?: string;
  /** Declared provides.events for the producing app (permission check). */
  readonly declaredEventTypes: readonly string[];
  readonly source?: 'emit' | 'publish-test' | 'replay';
  readonly eventId?: string;
}

export interface EnqueueJobFromCtxInput {
  readonly installationId: string;
  readonly appId: string;
  readonly handlerFunctionId: string;
  readonly payload: unknown;
  readonly runAt?: string;
  readonly delayMs?: number;
  readonly dedupeKey?: string;
  readonly maxAttempts?: number;
}

export interface EventsService {
  readonly store: EventsJobsSchedulesStore;
  readonly contracts: EventContractsRegistry;
  readonly subscriptions: SubscriptionsResolver;
  start(): void;
  stop(): Promise<void>;
  emit(input: EmitEventInput): { eventId: string; deliveryIds: string[] };
  /** Test/helper: wait for outstanding workflow fan-in promises from recent emits. */
  flushWorkflowFanIn(): Promise<void>;
  enqueueJob(input: EnqueueJobFromCtxInput): { jobId: string };
  tickOnce(): Promise<{ deliveries: number; jobs: number; schedules: number }>;
  publishTest(eventType: string, payload: unknown, version?: string): { eventId: string };
  replayDeadLetter(deadLetterId: string): { eventId: string; deliveryIds: string[] };
  createSchedule(input: {
    appId: string;
    installationId: string;
    name: string;
    expression: string;
    timezone?: string;
    handlerFunctionId: string;
    payload?: unknown;
    missedFirePolicy?: 'skip' | 'fire-once' | 'catch-up';
    catchUpLimit?: number;
    overlapPolicy?: 'skip' | 'queue';
  }): { scheduleId: string };
}

/** Optional workflow fan-in (wired after workflows service is constructed). */
export interface EventsWorkflowsPort {
  onEvent(input: {
    eventId: string;
    eventType: string;
    eventVersion: string;
    payload: unknown;
  }): Promise<{ started: string[] }>;
}

export interface EventsServiceOptions {
  readonly db: DatabaseSync;
  readonly registry: AppRegistry;
  readonly manager: BusinessDatabaseManager;
  readonly invoker: FunctionInvoker;
  readonly resolveInstallationId: (appId: string, version: string) => string | undefined;
  readonly logger: Logger;
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly clock?: Clock;
  readonly random?: RandomSource;
  readonly pollIntervalMs?: number;
  readonly maxInFlightDeliveries?: number;
  readonly maxInFlightJobs?: number;
  readonly leaseMs?: number;
  readonly ownerId?: string;
  /**
   * Lazy ref filled after workflows service starts. When set, every fan-out also
   * starts matching workflow definitions (Phase 16 / Phase 12 gap).
   */
  readonly workflowsRef?: { current: EventsWorkflowsPort | undefined };
}

function handlerInputEnvelope(delivery: {
  eventId: string;
  eventType: string;
  eventVersion: string;
  payloadJson: string;
  partitionKey: string | null;
  correlationId: string | null;
  causationId: string | null;
}): JsonValue {
  const payload = parseJsonPayload(delivery.payloadJson);
  return {
    id: delivery.eventId,
    type: delivery.eventType,
    version: delivery.eventVersion,
    payload,
    ...(delivery.partitionKey !== null ? { partitionKey: delivery.partitionKey } : {}),
    ...(delivery.correlationId !== null ? { correlationId: delivery.correlationId } : {}),
    ...(delivery.causationId !== null ? { causationId: delivery.causationId } : {}),
  };
}

export function createEventsService(options: EventsServiceOptions): EventsService {
  const clock = options.clock ?? systemClock;
  const random = options.random ?? systemRandom;
  const store = createEventsJobsSchedulesStore(options.db, clock);
  const contracts = createEventContractsRegistry({ registry: options.registry });
  const subscriptions = createSubscriptionsResolver({
    registry: options.registry,
    resolveInstallationId: options.resolveInstallationId,
  });
  const ownerId = options.ownerId ?? `runner_${randomBytes(6).toString('hex')}`;
  const maxInFlightDeliveries = options.maxInFlightDeliveries ?? 8;
  const maxInFlightJobs = options.maxInFlightJobs ?? 8;
  const leaseMs = options.leaseMs ?? 60_000;
  const pollIntervalMs = options.pollIntervalMs ?? 250;

  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = true;
  let inFlight = 0;
  let loopPromise: Promise<void> = Promise.resolve();
  const pendingWorkflowFanIns = new Set<Promise<void>>();

  const fanOut = (args: {
    eventId: string;
    eventType: string;
    eventVersion: string;
    payload: unknown;
    partitionKey?: string | null;
    producerInstallationId?: string | null;
    producerAppId?: string | null;
    correlationId?: string | null;
    causationId?: string | null;
    source: InsertDeliveryInput['source'];
    sourceDatabaseId?: string | null;
    outboxSeq?: number | null;
  }): { deliveryIds: string[]; workflowFanIn: Promise<void> } => {
    contracts.refresh();
    subscriptions.refresh();
    const contract = contracts.get(args.eventType, args.eventVersion);
    if (!contract) {
      throw new PlatformError(
        'NOT_FOUND',
        `Unknown event contract ${args.eventType}@${args.eventVersion}`,
      );
    }
    assertEventPayload(contract.payloadSchema, args.payload);

    const subs = subscriptions.forEvent(args.eventType);
    assertFanOutBound(subs.length);
    const inputs: InsertDeliveryInput[] = [];
    for (const sub of subs) {
      const compatible = sub.pinnedEventVersion === args.eventVersion;
      inputs.push({
        eventId: args.eventId,
        eventType: args.eventType,
        eventVersion: args.eventVersion,
        payload: args.payload,
        partitionKey: args.partitionKey ?? null,
        producerInstallationId: args.producerInstallationId ?? null,
        producerAppId: args.producerAppId ?? null,
        correlationId: args.correlationId ?? null,
        causationId: args.causationId ?? null,
        source: args.source,
        sourceDatabaseId: args.sourceDatabaseId ?? null,
        outboxSeq: args.outboxSeq ?? null,
        subscriberInstallationId: sub.subscriberInstallationId,
        subscriberAppId: sub.subscriberAppId,
        handlerFunctionId: sub.handlerFunctionId,
        handlerFunctionVersion: sub.handlerFunctionVersion,
        pinnedEventVersion: sub.pinnedEventVersion,
        ...(compatible
          ? {}
          : {
              initialStatus: 'dead_lettered' as const,
              deadLetterReason: 'incompatible_payload_version',
            }),
      });
    }
    const rows = store.insertDeliveries(inputs);
    // Workflow event fan-in (installed-app workflowRef / dependencies.events).
    const wf = options.workflowsRef?.current;
    const workflowFanIn = wf
      ? wf
          .onEvent({
            eventId: args.eventId,
            eventType: args.eventType,
            eventVersion: args.eventVersion,
            payload: args.payload,
          })
          .then(() => undefined)
          .catch((error: unknown) => {
            options.logger.log('error', 'events.workflows_fanin.failed', {
              eventId: args.eventId,
              eventType: args.eventType,
              message: error instanceof Error ? error.message : 'unknown',
            });
          })
      : Promise.resolve();
    pendingWorkflowFanIns.add(workflowFanIn);
    void workflowFanIn.finally(() => pendingWorkflowFanIns.delete(workflowFanIn));
    return { deliveryIds: rows.map((r: { id: string }) => r.id), workflowFanIn };
  };

  /** Depth of the causation chain ending at `causationId` (that event itself is depth `result`). */
  const chainDepthOf = (causationId: string): number => {
    const lookup = options.db.prepare(
      `SELECT causation_id FROM event_deliveries WHERE event_id = ? LIMIT 1`,
    );
    let depth = 0;
    let current: string | null = causationId;
    const seen = new Set<string>();
    while (current !== null && depth <= MAX_EVENT_CHAIN_DEPTH && !seen.has(current)) {
      seen.add(current);
      const row = lookup.get(current) as { causation_id: string | null } | undefined;
      if (!row || row.causation_id === null) break;
      depth += 1;
      current = row.causation_id;
    }
    return depth;
  };

  const assertChainDepth = (causationId: string): void => {
    // The new event sits one level below its cause.
    if (chainDepthOf(causationId) + 1 > MAX_EVENT_CHAIN_DEPTH) {
      throw new PlatformError(
        'RESOURCE_EXHAUSTED',
        `Event causation chain exceeds the bound of ${MAX_EVENT_CHAIN_DEPTH}`,
        { details: { limit: MAX_EVENT_CHAIN_DEPTH } },
      );
    }
  };

  const relayOutboxes = async (): Promise<number> => {
    let relayed = 0;
    const dbs = listLogicalDatabases(options.db).filter((d) => d.status === 'active');
    for (const logical of dbs) {
      const claimed = await options.manager.transaction(logical.alias, async (tx) => {
        // Access pending outbox through run/all on the transaction.
        const rows = tx.all(
          `SELECT seq, id, event_type, payload_json, created_at, dispatched_at
           FROM _platform_outbox WHERE dispatched_at IS NULL ORDER BY seq LIMIT 50`,
        );
        return rows.map((r: Record<string, unknown>) => ({
          seq: Number(r['seq']),
          id: String(r['id']),
          eventType: String(r['event_type']),
          payloadJson: String(r['payload_json']),
          createdAt: String(r['created_at']),
        }));
      });
      if (claimed.length === 0) continue;

      for (const row of claimed) {
        let payload: unknown;
        try {
          payload = JSON.parse(row.payloadJson);
        } catch {
          await options.manager.transaction(logical.alias, async (tx) => {
            tx.run(
              `UPDATE _platform_outbox SET dispatched_at = ? WHERE id = ? AND dispatched_at IS NULL`,
              [clock.now().toISOString(), row.id],
            );
          });
          continue;
        }
        // event_type encoding: `<type>@<version>` or bare type (latest provided)
        const at = row.eventType.lastIndexOf('@');
        const eventType = at > 0 ? row.eventType.slice(0, at) : row.eventType;
        const versionHint = at > 0 ? row.eventType.slice(at + 1) : undefined;
        contracts.refresh();
        const contract = versionHint
          ? contracts.get(eventType, versionHint)
          : contracts.get(eventType);
        if (!contract) {
          options.logger.log('warn', 'events.outbox.unknown-type', {
            eventType: row.eventType,
            outboxId: row.id,
          });
          await options.manager.transaction(logical.alias, async (tx) => {
            tx.run(
              `UPDATE _platform_outbox SET dispatched_at = ? WHERE id = ? AND dispatched_at IS NULL`,
              [clock.now().toISOString(), row.id],
            );
          });
          continue;
        }
        const partitionKey =
          payload &&
          typeof payload === 'object' &&
          !Array.isArray(payload) &&
          typeof (payload as { partitionKey?: unknown }).partitionKey === 'string'
            ? String((payload as { partitionKey: string }).partitionKey)
            : null;
        try {
          const fan = fanOut({
            eventId: row.id.startsWith('evt_') ? row.id : `evt_${row.id.replace(/^evt_/, '')}`,
            eventType: contract.eventType,
            eventVersion: contract.version,
            payload,
            partitionKey,
            source: 'outbox',
            sourceDatabaseId: logical.id,
            outboxSeq: row.seq,
          });
          void fan.workflowFanIn;
        } catch (err) {
          if (!(err instanceof PlatformError) || err.code !== 'VALIDATION_FAILED') throw err;
          // A payload that violates its contract can never succeed: log loudly and acknowledge so
          // one poison row cannot block every event behind it (head-of-line). Not delivered.
          options.logger.log('warn', 'events.outbox.invalid-payload', {
            eventType: row.eventType,
            outboxId: row.id,
          });
        }
        await options.manager.transaction(logical.alias, async (tx) => {
          tx.run(
            `UPDATE _platform_outbox SET dispatched_at = ? WHERE id = ? AND dispatched_at IS NULL`,
            [clock.now().toISOString(), row.id],
          );
        });
        relayed += 1;
      }
    }
    return relayed;
  };

  const deliverOne = async (): Promise<number> => {
    if (inFlight >= maxInFlightDeliveries) return 0;
    const batch = store.claimDeliveries({
      owner: ownerId,
      limit: Math.min(4, maxInFlightDeliveries - inFlight),
      leaseMs,
      now: clock.now(),
    });
    if (batch.length === 0) return 0;
    inFlight += batch.length;
    try {
      for (const delivery of batch) {
        try {
          const input = handlerInputEnvelope(delivery);
          await options.invoker.invokeFunction({
            caller: {
              workspaceId: options.workspaceId as never,
              environmentId: options.environmentId as never,
              actor: { kind: 'system' },
              depth: 0,
            },
            contractId: delivery.handlerFunctionId,
            version: delivery.handlerFunctionVersion,
            input,
            idempotencyKey: delivery.eventId,
            systemDeliveryIdempotency: true,
            causationEventId: delivery.eventId,
            correlationId: delivery.correlationId ?? newId('cor'),
          });
          store.markDelivered(delivery.id, clock.now());
        } catch (err) {
          const message = err instanceof Error ? err.message.slice(0, 500) : 'delivery failed';
          const attempts = delivery.attemptCount;
          if (attempts >= delivery.maxAttempts) {
            store.markDeliveryFailure({
              id: delivery.id,
              error: message,
              nextAttemptAt: clock.now().toISOString(),
              deadLetter: {
                reason: 'max_attempts',
                failure: { message, attempts },
              },
              now: clock.now(),
            });
          } else {
            const delay = computeBackoffMs({ attempt: attempts, random });
            const next = new Date(clock.now().getTime() + delay).toISOString();
            store.markDeliveryFailure({
              id: delivery.id,
              error: message,
              nextAttemptAt: next,
              now: clock.now(),
            });
          }
        }
      }
    } finally {
      inFlight -= batch.length;
    }
    return batch.length;
  };

  const runJobs = async (): Promise<number> => {
    const batch = store.claimJobs({
      owner: ownerId,
      limit: Math.min(4, maxInFlightJobs),
      leaseMs,
      now: clock.now(),
      maxInFlightPerApp: 4,
    });
    for (const job of batch) {
      try {
        const payload = parseJsonPayload(job.payloadJson);
        await options.invoker.invokeFunction({
          caller: {
            workspaceId: options.workspaceId as never,
            environmentId: options.environmentId as never,
            actor: { kind: 'system' },
            depth: 0,
          },
          contractId: job.handlerFunctionId,
          version: job.handlerFunctionVersion,
          input: payload,
          idempotencyKey: job.dedupeKey ?? `job:${job.id}`,
          systemDeliveryIdempotency: true,
          correlationId: newId('cor'),
        });
        store.markJobCompleted(job.id, clock.now());
      } catch (err) {
        const message = err instanceof Error ? err.message.slice(0, 500) : 'job failed';
        // Ambiguous = a previous run with this idempotency key may already have taken effect
        // (crash/restart left the key `failed_ambiguous`). Never auto-retry those. An ordinary handler
        // exception (surfaced as INTERNAL) released its idempotency claim, so a retry is safe.
        const reason =
          err instanceof PlatformError &&
          err.details &&
          typeof err.details === 'object' &&
          'reason' in err.details
            ? String((err.details as { reason?: unknown }).reason)
            : '';
        const ambiguous = reason === 'idempotency_ambiguous';
        if (ambiguous || job.attemptCount >= job.maxAttempts) {
          store.markJobFailure({
            id: job.id,
            error: message,
            nextAttemptAt: clock.now().toISOString(),
            outcome: ambiguous ? 'ambiguous' : 'failure',
            deadLetter: !ambiguous,
            now: clock.now(),
          });
        } else {
          const delay = computeBackoffMs({ attempt: job.attemptCount, random });
          store.markJobFailure({
            id: job.id,
            error: message,
            nextAttemptAt: new Date(clock.now().getTime() + delay).toISOString(),
            outcome: 'failure',
            now: clock.now(),
          });
        }
      }
    }
    return batch.length;
  };

  const runSchedules = async (): Promise<number> => {
    let fired = 0;
    const due = store.listDueSchedules(clock.now(), 20);
    for (const schedule of due) {
      if (!schedule.nextFireAt) continue;
      const nowMs = clock.now().getTime();
      const scheduledMs = Date.parse(schedule.nextFireAt);
      if (!Number.isFinite(scheduledMs) || scheduledMs > nowMs) continue;

      const fires = planScheduleFires({
        policy: schedule.missedFirePolicy,
        scheduledMs,
        nowMs,
        schedule: { expression: schedule.expression, timezone: schedule.timezone },
        everyEpochMs: Date.parse(schedule.createdAt),
        catchUpLimit: schedule.catchUpLimit,
      });

      let lastScheduled = scheduledMs;
      for (const fireMs of fires) {
        const scheduledAt = formatFireInstant(fireMs);
        const fireId = scheduleFireId(schedule.id, scheduledAt);
        const recorded = store.recordFire({
          scheduleId: schedule.id,
          scheduledAt,
          fireId,
          now: clock.now(),
        });
        if (recorded.fire.status === 'enqueued' && recorded.fire.jobId) {
          lastScheduled = fireMs;
          continue;
        }
        if (schedule.overlapPolicy === 'skip' && store.countInFlightJobs(schedule.appId) > 0) {
          // skip overlapping fire but still advance
          lastScheduled = fireMs;
          continue;
        }
        const job = store.enqueueJob({
          id: `job_${createHash('sha256').update(fireId).digest('hex').slice(0, 24)}`,
          installationId: schedule.installationId,
          appId: schedule.appId,
          handlerFunctionId: schedule.handlerFunctionId,
          handlerFunctionVersion: schedule.handlerFunctionVersion,
          payload: {
            ...(parseJsonPayload(schedule.payloadJson) as object),
            scheduleId: schedule.id,
            scheduledAt,
            fireId,
          },
          dedupeKey: fireId,
          runAt: clock.now().toISOString(),
        });
        store.completeFireEnqueue(fireId, job.id, clock.now());
        fired += 1;
        lastScheduled = fireMs;
      }

      let next: string | null;
      try {
        const nextMs = nextFireAfter(
          { expression: schedule.expression, timezone: schedule.timezone },
          Math.max(lastScheduled, nowMs),
          { everyEpochMs: Date.parse(schedule.createdAt) },
        );
        // For skip/fire-once after downtime: jump to next after now (skip already handled by advancing from last).
        next = formatFireInstant(nextMs);
      } catch {
        next = null;
      }
      store.updateScheduleNextFire(
        schedule.id,
        next,
        // A skipped (missed) occurrence is not a fire: leave `last_fire_at` untouched.
        fires.length > 0 ? formatFireInstant(lastScheduled) : undefined,
        clock.now(),
      );
    }
    return fired;
  };

  const tickOnce = async (): Promise<{ deliveries: number; jobs: number; schedules: number }> => {
    // Each phase is isolated: a failing phase is logged and must not starve the others.
    const phase = async (name: string, fn: () => Promise<number>): Promise<number> => {
      try {
        return await fn();
      } catch (err) {
        options.logger.log('error', 'events.phase.error', {
          phase: name,
          message: err instanceof Error ? err.message : String(err),
        });
        return 0;
      }
    };
    await phase('outbox', relayOutboxes);
    const deliveries = await phase('deliveries', deliverOne);
    const jobs = await phase('jobs', runJobs);
    const schedules = await phase('schedules', runSchedules);
    return { deliveries, jobs, schedules };
  };

  const service: EventsService = {
    store,
    contracts,
    subscriptions,
    start() {
      if (!stopped) return;
      stopped = false;
      timer = setInterval(() => {
        loopPromise = loopPromise
          .then(async () => {
            if (stopped) return;
            try {
              await tickOnce();
            } catch (err) {
              options.logger.log('error', 'events.loop.error', {
                message: err instanceof Error ? err.message : String(err),
              });
            }
          })
          .catch(() => undefined);
      }, pollIntervalMs);
      if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      await loopPromise;
    },
    emit(input) {
      if (!input.declaredEventTypes.includes(input.eventType)) {
        throw new PlatformError(
          'PERMISSION_DENIED',
          `Event "${input.eventType}" is not declared in provides.events`,
        );
      }
      contracts.refresh();
      let producerVersion = input.version;
      if (producerVersion === undefined && input.producerAppId) {
        const active = options.registry.getActiveRelease();
        const pin = active?.apps.find((a) => a.appId === input.producerAppId);
        if (pin) {
          const provided = options.registry
            .getVersion(pin.appId, pin.version)
            ?.manifest.provides.events.find((e) => e.id === input.eventType);
          if (provided) producerVersion = provided.version;
        }
      }
      const contract = producerVersion
        ? contracts.get(input.eventType, producerVersion)
        : contracts.get(input.eventType);
      if (!contract) {
        throw new PlatformError('NOT_FOUND', `Event contract not found: ${input.eventType}`);
      }
      producerVersion = contract.version;
      assertEventPayload(contract.payloadSchema, input.payload);
      if (!isJsonValue(input.payload)) {
        throw new PlatformError('VALIDATION_FAILED', 'Event payload must be JSON');
      }
      if (input.causationId !== undefined) assertChainDepth(input.causationId);
      const eventId = input.eventId ?? newId('evt');
      const fan = fanOut({
        eventId,
        eventType: input.eventType,
        eventVersion: producerVersion,
        payload: input.payload,
        partitionKey: input.partitionKey ?? null,
        producerInstallationId: input.producerInstallationId ?? null,
        producerAppId: input.producerAppId ?? null,
        correlationId: input.correlationId ?? null,
        causationId: input.causationId ?? null,
        source: input.source ?? 'emit',
      });
      void fan.workflowFanIn;
      return { eventId, deliveryIds: fan.deliveryIds };
    },
    async flushWorkflowFanIn() {
      await Promise.all([...pendingWorkflowFanIns]);
    },
    enqueueJob(input) {
      const published = options.registry
        .getActiveRelease()
        ?.apps.find((a) => a.appId === input.appId);
      const version =
        published &&
        options.registry
          .getVersion(input.appId, published.version)
          ?.manifest.provides.functions.find((f) => f.id === input.handlerFunctionId)?.version;
      if (!version) {
        throw new PlatformError(
          'NOT_FOUND',
          `Job handler function not found: ${input.handlerFunctionId}`,
        );
      }
      let runAt = input.runAt ?? clock.now().toISOString();
      if (input.delayMs !== undefined) {
        runAt = new Date(clock.now().getTime() + input.delayMs).toISOString();
      }
      const job = store.enqueueJob({
        installationId: input.installationId,
        appId: input.appId,
        handlerFunctionId: input.handlerFunctionId,
        handlerFunctionVersion: version,
        payload: input.payload,
        dedupeKey: input.dedupeKey ?? null,
        runAt,
        ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
      });
      return { jobId: job.id };
    },
    tickOnce,
    publishTest(eventType, payload, version) {
      contracts.refresh();
      const contract = version ? contracts.get(eventType, version) : contracts.get(eventType);
      if (!contract) {
        throw new PlatformError('NOT_FOUND', `Event contract not found: ${eventType}`);
      }
      assertEventPayload(contract.payloadSchema, payload);
      const eventId = newId('evt');
      const fan = fanOut({
        eventId,
        eventType: contract.eventType,
        eventVersion: contract.version,
        payload,
        source: 'publish-test',
      });
      void fan.workflowFanIn;
      return { eventId };
    },
    replayDeadLetter(deadLetterId) {
      const dl = store.getDeadLetter(deadLetterId);
      if (!dl) throw new PlatformError('NOT_FOUND', 'Dead letter not found');
      store.markDeadLetterReplayed(deadLetterId, clock.now());
      const payload = parseJsonPayload(dl.payloadJson);
      const eventId = newId('evt');
      subscriptions.refresh();
      const sub = subscriptions
        .list()
        .find(
          (s) =>
            s.subscriberInstallationId === dl.subscriberInstallationId &&
            s.handlerFunctionId === dl.handlerFunctionId,
        );
      const deliveryIds = store
        .insertDeliveries([
          {
            eventId,
            eventType: dl.eventType,
            eventVersion: dl.eventVersion,
            payload,
            source: 'replay',
            subscriberInstallationId: dl.subscriberInstallationId,
            subscriberAppId: sub?.subscriberAppId ?? 'unknown',
            handlerFunctionId: dl.handlerFunctionId,
            handlerFunctionVersion: sub?.handlerFunctionVersion ?? '1.0.0',
            pinnedEventVersion: dl.eventVersion,
          },
        ])
        .map((r: { id: string }) => r.id);
      return { eventId, deliveryIds };
    },
    createSchedule(input) {
      const timezone = input.timezone ?? 'UTC';
      try {
        parseScheduleExpression(input.expression);
        nextFireAfter({ expression: input.expression, timezone }, clock.now().getTime());
      } catch (err) {
        throw new PlatformError(
          'INVALID_REQUEST',
          err instanceof Error ? err.message : 'Invalid schedule expression or timezone',
        );
      }
      if (
        input.missedFirePolicy !== undefined &&
        !['skip', 'fire-once', 'catch-up'].includes(input.missedFirePolicy)
      ) {
        throw new PlatformError(
          'INVALID_REQUEST',
          'missedFirePolicy must be skip|fire-once|catch-up',
        );
      }
      if (input.overlapPolicy !== undefined && !['skip', 'queue'].includes(input.overlapPolicy)) {
        throw new PlatformError('INVALID_REQUEST', 'overlapPolicy must be skip|queue');
      }
      if (
        input.catchUpLimit !== undefined &&
        (!Number.isInteger(input.catchUpLimit) ||
          input.catchUpLimit < 1 ||
          input.catchUpLimit > 1000)
      ) {
        throw new PlatformError('INVALID_REQUEST', 'catchUpLimit must be an integer 1-1000');
      }
      const active = options.registry.getActiveRelease();
      const pin = active?.apps.find((a) => a.appId === input.appId && a.status === 'active');
      if (!pin) throw new PlatformError('NOT_FOUND', 'App not active in release');
      const published = options.registry.getVersion(input.appId, pin.version);
      const handler = published?.manifest.provides.functions.find(
        (f) => f.id === input.handlerFunctionId,
      );
      if (!handler) {
        throw new PlatformError(
          'NOT_FOUND',
          `Handler function not found: ${input.handlerFunctionId}`,
        );
      }
      // `@every` schedules anchor on creation time; compute the first fire from the stored
      // `created_at` so creation and later ticks agree on the same anchor.
      const schedule = store.createSchedule({
        installationId: input.installationId,
        appId: input.appId,
        name: input.name,
        expression: input.expression,
        timezone,
        handlerFunctionId: handler.id,
        handlerFunctionVersion: handler.version,
        payload: input.payload ?? {},
        ...(input.missedFirePolicy !== undefined
          ? { missedFirePolicy: input.missedFirePolicy }
          : {}),
        ...(input.catchUpLimit !== undefined ? { catchUpLimit: input.catchUpLimit } : {}),
        ...(input.overlapPolicy !== undefined ? { overlapPolicy: input.overlapPolicy } : {}),
        nextFireAt: null,
      });
      const nextMs = nextFireAfter(
        { expression: input.expression, timezone },
        clock.now().getTime(),
        {
          everyEpochMs: Date.parse(schedule.createdAt),
        },
      );
      store.updateScheduleNextFire(schedule.id, formatFireInstant(nextMs), undefined, clock.now());
      return { scheduleId: schedule.id };
    },
  };

  return service;
}

export function createScheduleRecordHelpers() {
  return {
    parseScheduleExpression,
    nextFireAfter,
    scheduleFireId,
    formatFireInstant,
  };
}
