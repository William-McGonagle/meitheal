import type { TestkitRunningRunner } from './runner-types.js';

/**
 * Drive the events/jobs/schedules loop once (when autoStart:false).
 * Real SQLite-backed deliveries — not an in-memory fake bus.
 */
export async function stepEventsOnce(
  runner: TestkitRunningRunner,
): Promise<{ deliveries: number; jobs: number; schedules: number }> {
  return runner.events.tickOnce();
}

/** Replay a dead-lettered delivery through the real events service. */
export function replayDeadLetterFixture(
  runner: TestkitRunningRunner,
  deadLetterId: string,
): { eventId: string; deliveryIds: string[] } {
  return runner.events.replayDeadLetter(deadLetterId);
}

/** Advance the injectable clock then tick the events loop. */
export async function advanceEvents(
  runner: TestkitRunningRunner,
  clock: { advance(ms: number): Date },
  ms: number,
): Promise<{ deliveries: number; jobs: number; schedules: number; now: Date }> {
  const now = clock.advance(ms);
  const tick = await runner.events.tickOnce();
  return { ...tick, now };
}
