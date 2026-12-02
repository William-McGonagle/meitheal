/**
 * Pure schedule timing: 5-field cron + `@every <duration>`, IANA timezones via Intl.
 *
 * DST rules (explicit):
 * - Spring-forward skipped local times: fire once at the next valid local instant.
 * - Fall-back repeated local times: fire once (first occurrence in wall-clock order).
 * - Never double-fire the same logical schedule instant.
 *
 * No Node imports — safe for unit tests without the runner.
 */

export type CronField =
  | { readonly kind: 'any' }
  | { readonly kind: 'list'; readonly values: readonly number[] }
  | { readonly kind: 'step'; readonly start: number; readonly step: number };

export interface CronExpression {
  readonly kind: 'cron';
  readonly minute: CronField;
  readonly hour: CronField;
  readonly dayOfMonth: CronField;
  readonly month: CronField;
  readonly dayOfWeek: CronField;
}

export interface EveryExpression {
  readonly kind: 'every';
  readonly intervalMs: number;
}

export type ScheduleExpression = CronExpression | EveryExpression;

export class ScheduleParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleParseError';
  }
}

const MAX_EVERY_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_EVERY_MS = 1_000;

function parseListOrAny(raw: string, min: number, max: number, field: string): CronField {
  if (raw === '*') return { kind: 'any' };
  const stepMatch = /^(\*|\d+)\/(\d+)$/.exec(raw);
  if (stepMatch) {
    const startRaw = stepMatch[1]!;
    const step = Number(stepMatch[2]);
    if (!Number.isInteger(step) || step < 1) {
      throw new ScheduleParseError(`invalid step in ${field}`);
    }
    const start = startRaw === '*' ? min : Number(startRaw);
    if (!Number.isInteger(start) || start < min || start > max) {
      throw new ScheduleParseError(`invalid step start in ${field}`);
    }
    return { kind: 'step', start, step };
  }
  const parts = raw.split(',');
  const values: number[] = [];
  for (const part of parts) {
    const range = /^(\d+)-(\d+)$/.exec(part);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a > b || a < min || b > max) {
        throw new ScheduleParseError(`invalid range in ${field}`);
      }
      for (let i = a; i <= b; i++) values.push(i);
      continue;
    }
    const n = Number(part);
    if (!Number.isInteger(n) || n < min || n > max) {
      throw new ScheduleParseError(`invalid value in ${field}`);
    }
    values.push(n);
  }
  return { kind: 'list', values: [...new Set(values)].sort((a, b) => a - b) };
}

function parseEvery(raw: string): EveryExpression {
  const m = /^@every\s+(\d+)(ms|s|m|h|d)$/i.exec(raw.trim());
  if (!m) throw new ScheduleParseError('invalid @every expression');
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  const mult =
    unit === 'ms'
      ? 1
      : unit === 's'
        ? 1000
        : unit === 'm'
          ? 60_000
          : unit === 'h'
            ? 3_600_000
            : 86_400_000;
  const intervalMs = n * mult;
  if (!Number.isFinite(intervalMs) || intervalMs < MIN_EVERY_MS || intervalMs > MAX_EVERY_MS) {
    throw new ScheduleParseError(
      `@every interval out of bounds (${MIN_EVERY_MS}-${MAX_EVERY_MS}ms)`,
    );
  }
  return { kind: 'every', intervalMs };
}

/** Parse a 5-field cron (`m h dom mon dow`) or `@every <n><unit>`. */
export function parseScheduleExpression(raw: string): ScheduleExpression {
  const trimmed = raw.trim();
  if (trimmed.startsWith('@every')) return parseEvery(trimmed);
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    throw new ScheduleParseError('cron must have exactly 5 fields (minute hour day month weekday)');
  }
  return {
    kind: 'cron',
    minute: parseListOrAny(parts[0]!, 0, 59, 'minute'),
    hour: parseListOrAny(parts[1]!, 0, 23, 'hour'),
    dayOfMonth: parseListOrAny(parts[2]!, 1, 31, 'dayOfMonth'),
    month: parseListOrAny(parts[3]!, 1, 12, 'month'),
    dayOfWeek: parseListOrAny(parts[4]!, 0, 6, 'dayOfWeek'),
  };
}

function fieldMatches(field: CronField, value: number): boolean {
  if (field.kind === 'any') return true;
  if (field.kind === 'list') return field.values.includes(value);
  if (value < field.start) return false;
  return (value - field.start) % field.step === 0;
}

function fieldValues(field: CronField, min: number, max: number): number[] {
  if (field.kind === 'any') {
    const out: number[] = [];
    for (let i = min; i <= max; i++) out.push(i);
    return out;
  }
  if (field.kind === 'list') return [...field.values];
  const out: number[] = [];
  for (let i = field.start; i <= max; i += field.step) out.push(i);
  return out;
}

interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0=Sun
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = dtfCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    dtfCache.set(timeZone, f);
  }
  return f;
}

function zonedParts(instantMs: number, timeZone: string): ZonedParts {
  const parts = formatter(timeZone).formatToParts(new Date(instantMs));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  let hour = Number(get('hour'));
  if (hour === 24) hour = 0;
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour,
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: weekdayMap[get('weekday')] ?? 0,
  };
}

/**
 * Resolve a local wall time in `timeZone` to a UTC epoch ms.
 * Ambiguous (fall-back) times: prefer the earlier UTC instant.
 * Non-existent (spring-forward) times: return null (caller advances).
 */
export function zonedLocalToUtc(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number | null {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Probe ±14h around the UTC guess for the matching local minute.
  const before = guess - 14 * 3600_000;
  const after = guess + 14 * 3600_000;
  let best: number | null = null;
  for (let t = before; t <= after; t += 60_000) {
    const p = zonedParts(t, timeZone);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute &&
      p.second === 0
    ) {
      if (best === null || t < best) best = t;
    }
  }
  return best;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function nextCronFire(expr: CronExpression, timeZone: string, afterMs: number): number {
  const afterParts = zonedParts(afterMs, timeZone);
  // Candidate search from the next local minute.
  let year = afterParts.year;
  let month = afterParts.month;
  let day = afterParts.day;
  let hour = afterParts.hour;
  let minute = afterParts.minute + 1;
  if (minute > 59) {
    minute = 0;
    hour += 1;
  }
  if (hour > 23) {
    hour = 0;
    day += 1;
  }

  const months = fieldValues(expr.month, 1, 12);
  const hours = fieldValues(expr.hour, 0, 23);
  const minutes = fieldValues(expr.minute, 0, 59);

  for (let guard = 0; guard < 366 * 24; guard++) {
    while (day > daysInMonth(year, month)) {
      day = 1;
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
    if (!fieldMatches(expr.month, month)) {
      // jump to next matching month
      const nextMonth = months.find((m) => m > month) ?? months[0];
      if (nextMonth === undefined) throw new ScheduleParseError('no month matches');
      if (nextMonth <= month) {
        year += 1;
      }
      month = nextMonth;
      day = 1;
      hour = 0;
      minute = 0;
      continue;
    }

    const dim = daysInMonth(year, month);
    for (let d = day; d <= dim; d++) {
      // Probe weekday via a UTC noon guess then adjust — use zonedLocalToUtc(12:00)
      const noon = zonedLocalToUtc(timeZone, year, month, d, 12, 0);
      if (noon === null) continue;
      const wd = zonedParts(noon, timeZone).weekday;
      const domOk = fieldMatches(expr.dayOfMonth, d);
      const dowOk = fieldMatches(expr.dayOfWeek, wd);
      const domAny = expr.dayOfMonth.kind === 'any';
      const dowAny = expr.dayOfWeek.kind === 'any';
      const dayOk = !domAny && !dowAny ? domOk || dowOk : (domAny || domOk) && (dowAny || dowOk);
      if (!dayOk) continue;

      const hourStart = d === day ? hour : 0;
      for (const h of hours) {
        if (h < hourStart) continue;
        const minuteStart = d === day && h === hour ? minute : 0;
        for (const m of minutes) {
          if (m < minuteStart) continue;
          const utc = zonedLocalToUtc(timeZone, year, month, d, h, m);
          if (utc === null) continue; // spring-forward gap
          if (utc > afterMs) return utc;
        }
      }
    }

    // next month
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
    day = 1;
    hour = 0;
    minute = 0;
  }
  throw new ScheduleParseError('no next fire within search horizon');
}

/**
 * Next fire strictly after `afterMs` (epoch ms).
 * For `@every`, fires align to `everyEpochMs + n*interval` (default epoch 0).
 */
export function nextFireAfter(
  schedule: { readonly expression: string; readonly timezone: string },
  afterMs: number,
  options?: { readonly everyEpochMs?: number },
): number {
  if (!Number.isFinite(afterMs)) throw new ScheduleParseError('afterMs must be finite');
  const expr = parseScheduleExpression(schedule.expression);
  const tz = schedule.timezone || 'UTC';
  try {
    zonedParts(afterMs, tz);
  } catch {
    throw new ScheduleParseError(`invalid IANA timezone "${tz}"`);
  }

  if (expr.kind === 'every') {
    const epoch = options?.everyEpochMs ?? 0;
    if (afterMs < epoch) return epoch;
    const elapsed = afterMs - epoch;
    const n = Math.floor(elapsed / expr.intervalMs) + 1;
    return epoch + n * expr.intervalMs;
  }

  return nextCronFire(expr, tz, afterMs);
}

/** Deterministic fire id material: scheduleId + ISO scheduled instant. */
export function formatFireInstant(ms: number): string {
  return new Date(ms).toISOString();
}

export type MissedFirePolicyName = 'skip' | 'fire-once' | 'catch-up';

export interface PlanScheduleFiresInput {
  readonly policy: MissedFirePolicyName;
  /** The occurrence that is due (the stored `next_fire_at`). */
  readonly scheduledMs: number;
  readonly nowMs: number;
  readonly schedule: { readonly expression: string; readonly timezone: string };
  readonly everyEpochMs: number;
  readonly catchUpLimit: number;
}

/**
 * Missed-run policy (pure). An occurrence is *on time* when the next occurrence after it is still in
 * the future; otherwise at least one later occurrence is also due and the runner was not running (or
 * was blocked) for a whole interval.
 *
 * - `skip`      fire only an on-time occurrence; missed occurrences are dropped (never recorded as fired).
 * - `fire-once` fire exactly one occurrence (the oldest due one) however many were missed.
 * - `catch-up`  fire every due occurrence oldest-first, bounded by `catchUpLimit`; the remainder is dropped.
 *
 * The scheduler only runs while the runner process runs: occurrences that fall while it is stopped are
 * handled by this policy on the next start, never executed "in the background".
 */
export function planScheduleFires(input: PlanScheduleFiresInput): number[] {
  if (input.scheduledMs > input.nowMs) return [];
  const step = (fromMs: number): number =>
    nextFireAfter(input.schedule, fromMs, { everyEpochMs: input.everyEpochMs });
  if (input.policy === 'fire-once') return [input.scheduledMs];
  if (input.policy === 'skip') {
    let onTime: boolean;
    try {
      onTime = step(input.scheduledMs) > input.nowMs;
    } catch {
      onTime = true;
    }
    return onTime ? [input.scheduledMs] : [];
  }
  const fires: number[] = [];
  let t = input.scheduledMs;
  while (t <= input.nowMs && fires.length < Math.max(1, input.catchUpLimit)) {
    fires.push(t);
    try {
      t = step(t);
    } catch {
      break;
    }
  }
  return fires;
}
