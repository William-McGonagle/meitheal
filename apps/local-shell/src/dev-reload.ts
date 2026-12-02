/**
 * Dev-overlay hot reload poll (Phase 14.02). `platform dev` bumps `reloadEpoch` on every successful
 * overlay build; the shell polls `GET /api/dev` and reloads the page when the epoch changes.
 * The first observed epoch is only a baseline and never triggers a reload.
 */

export const DEV_RELOAD_POLL_MS = 2000;

export interface DevReloadDeps {
  /** Fetch the current overlay epoch (rejections are swallowed: the next tick retries). */
  readonly getEpoch: () => Promise<number>;
  readonly reload: () => void;
}

export interface DevReloadPoller {
  /** One poll. Resolves once the epoch has been compared. */
  tick(): Promise<void>;
  /** Stop: in-flight results are ignored and no further reload is triggered. */
  cancel(): void;
}

export function createDevReloadPoller(deps: DevReloadDeps): DevReloadPoller {
  let lastEpoch: number | null = null;
  let cancelled = false;
  return {
    async tick() {
      let epoch: number;
      try {
        epoch = await deps.getEpoch();
      } catch {
        return;
      }
      if (cancelled) return;
      if (lastEpoch === null) {
        lastEpoch = epoch;
        return;
      }
      if (epoch !== lastEpoch) {
        lastEpoch = epoch;
        deps.reload();
      }
    },
    cancel() {
      cancelled = true;
    },
  };
}
