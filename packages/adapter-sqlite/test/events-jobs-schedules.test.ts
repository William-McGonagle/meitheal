import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createEventsJobsSchedulesStore, openControlDb, scheduleFireId } from '../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function open() {
  const dir = mkdtempSync(join(tmpdir(), 'ejs-'));
  dirs.push(dir);
  const { db } = openControlDb(join(dir, 'control.sqlite'));
  return { db, store: createEventsJobsSchedulesStore(db) };
}

describe('events-jobs-schedules store', () => {
  it('applies migration 0006 tables', () => {
    const { db } = open();
    const tables = (
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name IN (
            'event_deliveries','dead_letters','jobs','job_attempts','schedules','schedule_fires'
          ) ORDER BY name`,
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(tables).toEqual([
      'dead_letters',
      'event_deliveries',
      'job_attempts',
      'jobs',
      'schedule_fires',
      'schedules',
    ]);
  });

  it('inserts deliveries idempotently per event+subscriber', () => {
    const { store } = open();
    const a = store.insertDeliveries([
      {
        eventId: 'evt_1',
        eventType: 'notes.created',
        eventVersion: '1.0.0',
        payload: { id: 'n1' },
        source: 'emit',
        subscriberInstallationId: 'ins_a',
        subscriberAppId: 'app-a',
        handlerFunctionId: 'on.notes.created',
        handlerFunctionVersion: '1.0.0',
        pinnedEventVersion: '1.0.0',
      },
    ]);
    const b = store.insertDeliveries([
      {
        eventId: 'evt_1',
        eventType: 'notes.created',
        eventVersion: '1.0.0',
        payload: { id: 'n1' },
        source: 'emit',
        subscriberInstallationId: 'ins_a',
        subscriberAppId: 'app-a',
        handlerFunctionId: 'on.notes.created',
        handlerFunctionVersion: '1.0.0',
        pinnedEventVersion: '1.0.0',
      },
    ]);
    expect(a[0]!.id).toBe(b[0]!.id);
    expect(store.listDeliveries().length).toBe(1);
  });

  it('dead-letters incompatible versions on insert', () => {
    const { store } = open();
    store.insertDeliveries([
      {
        eventId: 'evt_2',
        eventType: 'notes.created',
        eventVersion: '2.0.0',
        payload: { id: 'n1' },
        source: 'emit',
        subscriberInstallationId: 'ins_a',
        subscriberAppId: 'app-a',
        handlerFunctionId: 'on.notes.created',
        handlerFunctionVersion: '1.0.0',
        pinnedEventVersion: '1.0.0',
        initialStatus: 'dead_lettered',
        deadLetterReason: 'incompatible_payload_version',
      },
    ]);
    expect(store.listDeadLetters()).toHaveLength(1);
    expect(store.listDeadLetters()[0]!.reason).toBe('incompatible_payload_version');
  });

  it('claims with lease and recovers expired leases', () => {
    const { store } = open();
    store.insertDeliveries([
      {
        eventId: 'evt_3',
        eventType: 'notes.created',
        eventVersion: '1.0.0',
        payload: { id: 'n1' },
        source: 'emit',
        subscriberInstallationId: 'ins_a',
        subscriberAppId: 'app-a',
        handlerFunctionId: 'on.notes.created',
        handlerFunctionVersion: '1.0.0',
        pinnedEventVersion: '1.0.0',
      },
    ]);
    const t0 = new Date();
    const claimed = store.claimDeliveries({ owner: 'r1', limit: 1, leaseMs: 1000, now: t0 });
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.status).toBe('leased');
    const none = store.claimDeliveries({ owner: 'r2', limit: 1, leaseMs: 1000, now: t0 });
    expect(none).toHaveLength(0);
    const recovered = store.claimDeliveries({
      owner: 'r2',
      limit: 1,
      leaseMs: 1000,
      now: new Date(t0.getTime() + 2000),
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.leaseOwner).toBe('r2');
  });

  it('orders per partition key', () => {
    const { store } = open();
    store.insertDeliveries([
      {
        eventId: 'evt_a',
        eventType: 'notes.created',
        eventVersion: '1.0.0',
        payload: { n: 1 },
        partitionKey: 'agg1',
        source: 'emit',
        subscriberInstallationId: 'ins_a',
        subscriberAppId: 'app-a',
        handlerFunctionId: 'on.notes.created',
        handlerFunctionVersion: '1.0.0',
        pinnedEventVersion: '1.0.0',
      },
      {
        eventId: 'evt_b',
        eventType: 'notes.created',
        eventVersion: '1.0.0',
        payload: { n: 2 },
        partitionKey: 'agg1',
        source: 'emit',
        subscriberInstallationId: 'ins_a',
        subscriberAppId: 'app-a',
        handlerFunctionId: 'on.notes.created',
        handlerFunctionVersion: '1.0.0',
        pinnedEventVersion: '1.0.0',
      },
      {
        eventId: 'evt_c',
        eventType: 'notes.created',
        eventVersion: '1.0.0',
        payload: { n: 3 },
        partitionKey: 'agg2',
        source: 'emit',
        subscriberInstallationId: 'ins_a',
        subscriberAppId: 'app-a',
        handlerFunctionId: 'on.notes.created',
        handlerFunctionVersion: '1.0.0',
        pinnedEventVersion: '1.0.0',
      },
    ]);
    const t0 = new Date();
    const first = store.claimDeliveries({ owner: 'r1', limit: 10, now: t0 });
    const keys = first.map((d) => d.partitionKey);
    expect(keys.filter((k) => k === 'agg1')).toHaveLength(1);
    expect(keys).toContain('agg2');
  });

  it('marks delivered and failures to dead letter', () => {
    const { store } = open();
    store.insertDeliveries([
      {
        eventId: 'evt_d',
        eventType: 'notes.created',
        eventVersion: '1.0.0',
        payload: { id: 'n1' },
        source: 'emit',
        subscriberInstallationId: 'ins_a',
        subscriberAppId: 'app-a',
        handlerFunctionId: 'on.notes.created',
        handlerFunctionVersion: '1.0.0',
        pinnedEventVersion: '1.0.0',
        maxAttempts: 2,
      },
    ]);
    const t0 = new Date();
    const [row] = store.claimDeliveries({ owner: 'r1', limit: 1, now: t0 });
    store.markDeliveryFailure({
      id: row!.id,
      error: 'boom',
      nextAttemptAt: new Date(t0.getTime() + 1000).toISOString(),
      now: t0,
    });
    const [row2] = store.claimDeliveries({
      owner: 'r1',
      limit: 1,
      now: new Date(t0.getTime() + 2000),
    });
    store.markDeliveryFailure({
      id: row2!.id,
      error: 'boom2',
      nextAttemptAt: new Date(t0.getTime() + 3000).toISOString(),
      deadLetter: { reason: 'max_attempts' },
      now: new Date(t0.getTime() + 2000),
    });
    expect(store.listDeadLetters()).toHaveLength(1);
  });

  it('does not resurrect cancelled/delivered rows when a stale caller reports failure', () => {
    const { store } = open();
    const job = store.enqueueJob({
      installationId: 'ins_a',
      appId: 'app-a',
      handlerFunctionId: 'jobs.work',
      handlerFunctionVersion: '1.0.0',
      payload: {},
    });
    const [claimed] = store.claimJobs({ owner: 'r1', limit: 1 });
    expect(claimed!.id).toBe(job.id);
    store.cancelJob(job.id);
    const after = store.markJobFailure({
      id: job.id,
      error: 'late',
      nextAttemptAt: new Date().toISOString(),
      outcome: 'failure',
    });
    expect(after.status).toBe('cancelled');

    store.insertDeliveries([
      {
        eventId: 'evt_stale',
        eventType: 'notes.created',
        eventVersion: '1.0.0',
        payload: {},
        source: 'emit',
        subscriberInstallationId: 'ins_a',
        subscriberAppId: 'app-a',
        handlerFunctionId: 'on.notes.created',
        handlerFunctionVersion: '1.0.0',
        pinnedEventVersion: '1.0.0',
      },
    ]);
    const [d] = store.claimDeliveries({ owner: 'r1', limit: 1 });
    store.markDelivered(d!.id);
    const row = store.markDeliveryFailure({
      id: d!.id,
      error: 'late',
      nextAttemptAt: new Date().toISOString(),
      deadLetter: { reason: 'max_attempts' },
    });
    expect(row.status).toBe('delivered');
    expect(store.listDeadLetters()).toHaveLength(0);
  });

  it('rejects oversized payloads', () => {
    const { store } = open();
    expect(() =>
      store.insertDeliveries([
        {
          eventId: 'evt_big',
          eventType: 'notes.created',
          eventVersion: '1.0.0',
          payload: { x: 'y'.repeat(70_000) },
          source: 'emit',
          subscriberInstallationId: 'ins_a',
          subscriberAppId: 'app-a',
          handlerFunctionId: 'on.notes.created',
          handlerFunctionVersion: '1.0.0',
          pinnedEventVersion: '1.0.0',
        },
      ]),
    ).toThrow(/size bound/);
  });

  it('enqueues jobs with dedupe and cancel', () => {
    const { store } = open();
    const j1 = store.enqueueJob({
      installationId: 'ins_a',
      appId: 'app-a',
      handlerFunctionId: 'jobs.work',
      handlerFunctionVersion: '1.0.0',
      payload: { n: 1 },
      dedupeKey: 'd1',
    });
    const j2 = store.enqueueJob({
      installationId: 'ins_a',
      appId: 'app-a',
      handlerFunctionId: 'jobs.work',
      handlerFunctionVersion: '1.0.0',
      payload: { n: 2 },
      dedupeKey: 'd1',
    });
    expect(j1.id).toBe(j2.id);
    store.cancelJob(j1.id);
    expect(store.getJob(j1.id)!.status).toBe('cancelled');
  });

  it('claims jobs with concurrency limit per app', () => {
    const { store } = open();
    for (let i = 0; i < 5; i++) {
      store.enqueueJob({
        installationId: 'ins_a',
        appId: 'app-a',
        handlerFunctionId: 'jobs.work',
        handlerFunctionVersion: '1.0.0',
        payload: { i },
      });
    }
    const t0 = new Date();
    const claimed = store.claimJobs({ owner: 'r1', limit: 10, now: t0, maxInFlightPerApp: 2 });
    expect(claimed).toHaveLength(2);
  });

  it('records schedule fires without double-enqueue', () => {
    const { store } = open();
    const schedule = store.createSchedule({
      installationId: 'ins_a',
      appId: 'app-a',
      name: 'hourly',
      expression: '0 * * * *',
      timezone: 'UTC',
      handlerFunctionId: 'jobs.work',
      handlerFunctionVersion: '1.0.0',
      nextFireAt: '2024-01-01T01:00:00.000Z',
    });
    const scheduledAt = '2024-01-01T01:00:00.000Z';
    const fireId = scheduleFireId(schedule.id, scheduledAt);
    const a = store.recordFire({ scheduleId: schedule.id, scheduledAt, fireId });
    const b = store.recordFire({ scheduleId: schedule.id, scheduledAt, fireId });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(a.fire.id).toBe(b.fire.id);
    const job = store.enqueueJob({
      id: 'job_fire1',
      installationId: 'ins_a',
      appId: 'app-a',
      handlerFunctionId: 'jobs.work',
      handlerFunctionVersion: '1.0.0',
      payload: {},
      dedupeKey: fireId,
    });
    store.completeFireEnqueue(fireId, job.id);
    expect(store.getFire(fireId)!.status).toBe('enqueued');
  });

  it('lists and pauses schedules', () => {
    const { store } = open();
    const s = store.createSchedule({
      installationId: 'ins_a',
      appId: 'app-a',
      name: 'daily',
      expression: '0 0 * * *',
      timezone: 'UTC',
      handlerFunctionId: 'jobs.work',
      handlerFunctionVersion: '1.0.0',
      nextFireAt: '2024-01-02T00:00:00.000Z',
    });
    store.updateScheduleStatus(s.id, 'paused');
    expect(store.getSchedule(s.id)!.status).toBe('paused');
    expect(store.listDueSchedules(new Date('2025-01-01T00:00:00.000Z'))).toHaveLength(0);
  });
});
