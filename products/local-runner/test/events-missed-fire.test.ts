import { describe, expect, it } from 'vitest';
import {
  formatFireInstant,
  planScheduleFires,
  type MissedFirePolicyName,
} from '../src/events/events-cron.js';
import { scheduleFireId } from '@meitheal/adapter-sqlite';

/**
 * Missed-fire policies exercised against the SAME pure planner the scheduler uses
 * (`planScheduleFires`). Runner-level behaviour is in events-gate.test.ts.
 */
const epoch = Date.parse('2024-01-01T00:00:00.000Z');

function plan(
  policy: MissedFirePolicyName,
  scheduledMs: number,
  nowMs: number,
  catchUpLimit = 10,
): number[] {
  return planScheduleFires({
    policy,
    scheduledMs,
    nowMs,
    schedule: { expression: '@every 1s', timezone: 'UTC' },
    everyEpochMs: epoch,
    catchUpLimit,
  });
}

describe('missed-fire policies', () => {
  it('nothing fires before the occurrence is due', () => {
    for (const policy of ['skip', 'fire-once', 'catch-up'] as const) {
      expect(plan(policy, epoch + 2000, epoch + 1000)).toEqual([]);
    }
  });

  it('skip fires an on-time occurrence', () => {
    // due at +1s, now +1.5s: the next occurrence (+2s) is still in the future
    expect(plan('skip', epoch + 1000, epoch + 1500)).toEqual([epoch + 1000]);
  });

  it('skip drops occurrences once a later one is also due (missed)', () => {
    expect(plan('skip', epoch + 1000, epoch + 10_000)).toEqual([]);
  });

  it('fire-once fires a single instant after downtime', () => {
    expect(plan('fire-once', epoch + 1000, epoch + 60_000)).toEqual([epoch + 1000]);
  });

  it('catch-up is bounded and oldest-first', () => {
    const fires = plan('catch-up', epoch + 1000, epoch + 60_000, 5);
    expect(fires).toEqual([1000, 2000, 3000, 4000, 5000].map((n) => epoch + n));
  });

  it('catch-up stops at now', () => {
    const fires = plan('catch-up', epoch + 1000, epoch + 3500, 100);
    expect(fires).toEqual([1000, 2000, 3000].map((n) => epoch + n));
  });
});

describe('scheduleFireId determinism', () => {
  it('is stable for schedule+instant', () => {
    const a = scheduleFireId('sch_1', '2024-01-01T00:00:00.000Z');
    const b = scheduleFireId('sch_1', '2024-01-01T00:00:00.000Z');
    const c = scheduleFireId('sch_1', '2024-01-01T00:00:01.000Z');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a.startsWith('sfire_')).toBe(true);
  });

  it('formatFireInstant is ISO', () => {
    expect(formatFireInstant(0)).toBe('1970-01-01T00:00:00.000Z');
  });
});
