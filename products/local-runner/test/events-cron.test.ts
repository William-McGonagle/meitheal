import { describe, expect, it } from 'vitest';
import {
  nextFireAfter,
  parseScheduleExpression,
  ScheduleParseError,
  zonedLocalToUtc,
} from '../src/events/events-cron.js';
import { computeBackoffMs, SequenceRandomFixture } from '../src/events/events-backoff.js';

describe('parseScheduleExpression', () => {
  it('parses 5-field star cron', () => {
    const e = parseScheduleExpression('* * * * *');
    expect(e.kind).toBe('cron');
  });

  it('parses lists and ranges', () => {
    const e = parseScheduleExpression('0,15,30 9-17 * * 1-5');
    expect(e.kind).toBe('cron');
    if (e.kind !== 'cron') return;
    expect(e.minute.kind).toBe('list');
    expect(e.hour.kind).toBe('list');
  });

  it('parses steps', () => {
    const e = parseScheduleExpression('*/15 * * * *');
    expect(e.kind).toBe('cron');
  });

  it('rejects wrong field count', () => {
    expect(() => parseScheduleExpression('* * *')).toThrow(ScheduleParseError);
  });

  it('rejects out-of-range minute', () => {
    expect(() => parseScheduleExpression('60 * * * *')).toThrow(ScheduleParseError);
  });

  it('parses @every seconds', () => {
    const e = parseScheduleExpression('@every 30s');
    expect(e).toEqual({ kind: 'every', intervalMs: 30_000 });
  });

  it('parses @every hours', () => {
    expect(parseScheduleExpression('@every 2h')).toEqual({ kind: 'every', intervalMs: 7_200_000 });
  });

  it('rejects tiny @every', () => {
    expect(() => parseScheduleExpression('@every 10ms')).toThrow(ScheduleParseError);
  });

  it('rejects huge @every', () => {
    expect(() => parseScheduleExpression('@every 40d')).toThrow(ScheduleParseError);
  });
});

describe('nextFireAfter cron UTC', () => {
  it('fires next minute', () => {
    const after = Date.parse('2024-01-01T00:00:00.000Z');
    const next = nextFireAfter({ expression: '* * * * *', timezone: 'UTC' }, after);
    expect(new Date(next).toISOString()).toBe('2024-01-01T00:01:00.000Z');
  });

  it('respects hour/minute', () => {
    const after = Date.parse('2024-06-01T08:00:00.000Z');
    const next = nextFireAfter({ expression: '30 9 * * *', timezone: 'UTC' }, after);
    expect(new Date(next).toISOString()).toBe('2024-06-01T09:30:00.000Z');
  });

  it('handles month-end', () => {
    const after = Date.parse('2024-01-31T23:00:00.000Z');
    const next = nextFireAfter({ expression: '0 0 1 * *', timezone: 'UTC' }, after);
    expect(new Date(next).toISOString()).toBe('2024-02-01T00:00:00.000Z');
  });

  it('handles leap day', () => {
    const after = Date.parse('2024-02-28T12:00:00.000Z');
    const next = nextFireAfter({ expression: '0 0 29 2 *', timezone: 'UTC' }, after);
    expect(new Date(next).toISOString()).toBe('2024-02-29T00:00:00.000Z');
  });

  it('skips non-leap Feb 29', () => {
    const after = Date.parse('2023-02-28T12:00:00.000Z');
    const next = nextFireAfter({ expression: '0 0 29 2 *', timezone: 'UTC' }, after);
    expect(new Date(next).toISOString()).toBe('2024-02-29T00:00:00.000Z');
  });

  it('weekday restriction', () => {
    // 2024-01-01 was Monday
    const after = Date.parse('2024-01-01T00:00:00.000Z');
    const next = nextFireAfter({ expression: '0 12 * * 5', timezone: 'UTC' }, after);
    expect(new Date(next).getUTCDay()).toBe(5);
  });
});

describe('nextFireAfter DST America/New_York', () => {
  it('spring forward: skipped 2:30am fires at next valid', () => {
    // 2024-03-10 02:00 local skipped in America/New_York
    const before = Date.parse('2024-03-10T06:30:00.000Z'); // 01:30 EST
    const next = nextFireAfter({ expression: '30 2 * * *', timezone: 'America/New_York' }, before);
    // 2:30 never exists; next matching after gap is next day 02:30 EDT = 06:30Z
    expect(new Date(next).toISOString()).toBe('2024-03-11T06:30:00.000Z');
  });

  it('fall back: repeated 1:30am fires once', () => {
    // 2024-11-03 fall back; 01:30 appears twice
    const before = Date.parse('2024-11-03T04:00:00.000Z'); // midnight EDT
    const next = nextFireAfter({ expression: '30 1 * * *', timezone: 'America/New_York' }, before);
    const again = nextFireAfter({ expression: '30 1 * * *', timezone: 'America/New_York' }, next);
    expect(again).toBeGreaterThan(next);
    // Only one fire on that local calendar day
    const d1 = new Date(next).toLocaleString('en-US', { timeZone: 'America/New_York' });
    const d2 = new Date(again).toLocaleString('en-US', { timeZone: 'America/New_York' });
    expect(d1).not.toEqual(d2);
  });
});

describe('Asia/Kolkata half-hour offset', () => {
  it('schedules correctly with +05:30', () => {
    const after = Date.parse('2024-05-01T00:00:00.000Z');
    const next = nextFireAfter({ expression: '0 10 * * *', timezone: 'Asia/Kolkata' }, after);
    // 10:00 IST = 04:30Z
    expect(new Date(next).toISOString()).toBe('2024-05-01T04:30:00.000Z');
  });
});

describe('@every', () => {
  it('aligns to epoch', () => {
    const epoch = Date.parse('2024-01-01T00:00:00.000Z');
    const after = epoch + 2500;
    const next = nextFireAfter({ expression: '@every 1s', timezone: 'UTC' }, after, {
      everyEpochMs: epoch,
    });
    expect(next).toBe(epoch + 3000);
  });

  it('next after exact boundary', () => {
    const epoch = 0;
    const next = nextFireAfter({ expression: '@every 5s', timezone: 'UTC' }, 10_000, {
      everyEpochMs: epoch,
    });
    expect(next).toBe(15_000);
  });
});

describe('zonedLocalToUtc', () => {
  it('resolves kolkata', () => {
    const ms = zonedLocalToUtc('Asia/Kolkata', 2024, 5, 1, 10, 0);
    expect(ms).toBe(Date.parse('2024-05-01T04:30:00.000Z'));
  });

  it('returns null for spring-forward gap', () => {
    const ms = zonedLocalToUtc('America/New_York', 2024, 3, 10, 2, 30);
    expect(ms).toBeNull();
  });
});

describe('computeBackoffMs', () => {
  it('grows exponentially with zero jitter', () => {
    const random = new SequenceRandomFixture([0]);
    expect(
      computeBackoffMs({ attempt: 1, baseMs: 100, maxMs: 10_000, jitterRatio: 0, random }),
    ).toBe(100);
    expect(
      computeBackoffMs({ attempt: 2, baseMs: 100, maxMs: 10_000, jitterRatio: 0, random }),
    ).toBe(200);
    expect(
      computeBackoffMs({ attempt: 3, baseMs: 100, maxMs: 10_000, jitterRatio: 0, random }),
    ).toBe(400);
  });

  it('caps at maxMs', () => {
    const random = new SequenceRandomFixture([0]);
    expect(
      computeBackoffMs({ attempt: 20, baseMs: 1000, maxMs: 5_000, jitterRatio: 0, random }),
    ).toBe(5_000);
  });

  it('applies jitter deterministically', () => {
    const random = new SequenceRandomFixture([0.5]);
    const v = computeBackoffMs({
      attempt: 1,
      baseMs: 1000,
      maxMs: 10_000,
      jitterRatio: 0.2,
      random,
    });
    expect(v).toBe(1000 + Math.floor(1000 * 0.2 * 0.5));
  });
});
