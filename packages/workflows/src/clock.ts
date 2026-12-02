/**
 * Pure test clock with explicit advancement.
 * No Date.now / timers — hosts and tests pass `now` into the interpreter.
 */
export class TestClock {
  private _now: number;

  constructor(startMs = 0) {
    if (!Number.isFinite(startMs) || startMs < 0) {
      throw new RangeError('TestClock start must be a non-negative finite number');
    }
    this._now = startMs;
  }

  /** Current instant in epoch milliseconds. */
  now(): number {
    return this._now;
  }

  /** Advance the clock by `ms` milliseconds (must be ≥ 0). Returns the new time. */
  advance(ms: number): number {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new RangeError('TestClock.advance requires a non-negative finite number');
    }
    this._now += ms;
    return this._now;
  }

  /** Jump to an absolute epoch ms (must be ≥ current). */
  set(ms: number): number {
    if (!Number.isFinite(ms) || ms < this._now) {
      throw new RangeError('TestClock.set requires a finite time ≥ current');
    }
    this._now = ms;
    return this._now;
  }
}
