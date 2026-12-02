import { describe, expect, it, vi } from 'vitest';
import { createDevReloadPoller } from '../src/dev-reload';

function setup(epochs: Array<number | Error>) {
  const queue = [...epochs];
  const reload = vi.fn();
  const poller = createDevReloadPoller({
    getEpoch: async () => {
      const next = queue.shift();
      if (next === undefined) throw new Error('no more epochs');
      if (next instanceof Error) throw next;
      return next;
    },
    reload,
  });
  return { poller, reload };
}

describe('dev reload poll (14.02)', () => {
  it('uses the first epoch as a baseline and reloads only when the epoch changes', async () => {
    const { poller, reload } = setup([3, 3, 4, 4, 5]);
    await poller.tick(); // baseline
    await poller.tick(); // unchanged
    expect(reload).not.toHaveBeenCalled();
    await poller.tick(); // 3 -> 4
    expect(reload).toHaveBeenCalledTimes(1);
    await poller.tick(); // unchanged
    expect(reload).toHaveBeenCalledTimes(1);
    await poller.tick(); // 4 -> 5
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('survives transient fetch errors without reloading or losing the baseline', async () => {
    const { poller, reload } = setup([1, new Error('offline'), 1, 2]);
    await poller.tick();
    await poller.tick();
    await poller.tick();
    expect(reload).not.toHaveBeenCalled();
    await poller.tick();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload after cancel (component unmounted)', async () => {
    const { poller, reload } = setup([1, 2]);
    await poller.tick();
    poller.cancel();
    await poller.tick();
    expect(reload).not.toHaveBeenCalled();
  });
});
