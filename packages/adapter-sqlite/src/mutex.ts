/**
 * Async mutex / FIFO queue for serializing writers (and all gateway access) per logical database.
 *
 * Contention strategy (03.02):
 * - Each logical database has one mutex. Every parameterized SQL entry point and every
 *   transaction acquires it for the full duration of the operation.
 * - Writers therefore never interleave on the same `DatabaseSync` connection. Concurrent
 *   callers queue and run one-at-a-time (application-level serialization).
 * - Cross-process lock contention still surfaces as SQLite BUSY after `busy_timeout`; the
 *   manager maps that to retryable `RESOURCE_EXHAUSTED` rather than hanging forever.
 * - Workspace backup acquires every database mutex (and the control path) so in-flight
 *   serialized writers finish and new writers wait until the backup releases.
 */
export class AsyncMutex {
  #tail: Promise<void> = Promise.resolve();
  #locked = false;

  get locked(): boolean {
    return this.#locked;
  }

  async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prior = this.#tail;
    this.#tail = prior.then(() => next);
    await prior;
    this.#locked = true;
    try {
      return await fn();
    } finally {
      this.#locked = false;
      release();
    }
  }
}
