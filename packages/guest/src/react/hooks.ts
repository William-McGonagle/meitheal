import { useCallback, useMemo } from 'react';
import { useGuestContext } from './context.js';

export function useInvoke(): (contractId: string, input?: unknown) => Promise<unknown> {
  return useGuestContext().invoke;
}

export function useNavigate(): (route: string) => void {
  return useGuestContext().navigate;
}

export function useToast(): (
  message: string,
  tone?: 'info' | 'success' | 'warning' | 'error',
) => void {
  return useGuestContext().toast;
}

export function useGuestParams(): Record<string, unknown> {
  return useGuestContext().params;
}

export function useGuestReady(): boolean {
  return useGuestContext().ready;
}

/**
 * Live props from the host page `<Slot>` (serializable data + bridged callbacks).
 * Falls back to route `params` keys when a prop is missing (bring-up / deep links).
 */
export function useSlotProps<T extends Record<string, unknown> = Record<string, unknown>>(): T {
  const { slotProps, slotCallbackIds, callSlotCallback, params } = useGuestContext();

  return useMemo(() => {
    const out: Record<string, unknown> = { ...params, ...slotProps };
    for (const id of slotCallbackIds) {
      out[id] = (...args: unknown[]) => callSlotCallback(id, args);
    }
    return out as T;
  }, [slotProps, slotCallbackIds, callSlotCallback, params]);
}

/** Claim a named slot region (usually used internally by `<Slot>`). */
export function useSlotClaim(slotId: string): { claim: () => void; release: () => void } {
  const { claimSlot, releaseSlot } = useGuestContext();
  return {
    claim: useCallback(() => claimSlot(slotId), [claimSlot, slotId]),
    release: useCallback(() => releaseSlot(slotId), [releaseSlot, slotId]),
  };
}
