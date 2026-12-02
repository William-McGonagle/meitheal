/**
 * Bounded exponential backoff with injectable random for deterministic tests.
 */

export interface RandomSource {
  /** Uniform float in [0, 1). */
  next(): number;
}

export const systemRandom: RandomSource = {
  next: () => Math.random(),
};

export interface BackoffOptions {
  readonly attempt: number; // 1-based attempt that just failed
  readonly baseMs?: number;
  readonly maxMs?: number;
  readonly jitterRatio?: number; // 0..1 fraction of delay
  readonly random?: RandomSource;
}

export function computeBackoffMs(options: BackoffOptions): number {
  const base = options.baseMs ?? 500;
  const max = options.maxMs ?? 60_000;
  const jitterRatio = options.jitterRatio ?? 0.2;
  const random = options.random ?? systemRandom;
  const exp = Math.min(max, base * 2 ** Math.max(0, options.attempt - 1));
  const jitter = exp * jitterRatio * random.next();
  return Math.min(max, Math.floor(exp + jitter));
}

/** Controllable random fixture for tests. */
export class SequenceRandomFixture implements RandomSource {
  #i = 0;
  constructor(private readonly values: readonly number[]) {
    if (values.length === 0) throw new RangeError('SequenceRandomFixture requires values');
  }
  next(): number {
    const v = this.values[this.#i % this.values.length]!;
    this.#i += 1;
    if (v < 0 || v >= 1) throw new RangeError('random values must be in [0,1)');
    return v;
  }
}
