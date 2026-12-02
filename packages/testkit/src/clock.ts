import type { Clock } from '@meitheal/adapter-sqlite';
import { TestClock } from '@meitheal/workflows';

/**
 * Deterministic wall-clock fixture for runner-backed tests (events/workflows).
 * Named *Fixture* so it is never selected as a production clock.
 */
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

/** Re-export portable workflow TestClock (no Date.now). */
export { TestClock };
