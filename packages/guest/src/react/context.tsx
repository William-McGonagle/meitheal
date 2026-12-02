import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  createGuestBridgeClient,
  type ContributionEntry,
  type HostToGuestMessage,
} from '../index.js';

export interface GuestContextValue {
  readonly appId: string | undefined;
  readonly viewId: string | undefined;
  readonly params: Record<string, unknown>;
  readonly route: string | undefined;
  readonly ready: boolean;
  readonly shellOrigin: string;
  /** Active contributions keyed by interface slot id (host pages). */
  readonly contributions: Readonly<Record<string, readonly ContributionEntry[]>>;
  /** Live props pushed from a parent `<Slot>` into this contribution frame. */
  readonly slotProps: Record<string, unknown>;
  /** Bridged callback names available via `callSlotCallback`. */
  readonly slotCallbackIds: readonly string[];
  readonly invoke: (contractId: string, input?: unknown) => Promise<unknown>;
  readonly navigate: (route: string) => void;
  readonly toast: (message: string, tone?: 'info' | 'success' | 'warning' | 'error') => void;
  readonly claimSlot: (slotId: string) => void;
  readonly releaseSlot: (slotId: string) => void;
  readonly callSlotCallback: (callbackId: string, args?: unknown[]) => Promise<unknown>;
}

const GuestContext = createContext<GuestContextValue | null>(null);

function resolveShellOrigin(): string {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get('shellOrigin');
  if (fromQuery) return fromQuery;
  return window.location.origin;
}

export interface GuestProviderProps {
  readonly children: ReactNode;
  readonly shellOrigin?: string;
}

export function GuestProvider({ children, shellOrigin }: GuestProviderProps) {
  const origin = shellOrigin ?? resolveShellOrigin();
  const [init, setInit] = useState<Extract<HostToGuestMessage, { type: 'init' }> | undefined>();
  const [ready, setReady] = useState(false);
  const [slotProps, setSlotProps] = useState<Record<string, unknown>>({});
  const [slotCallbackIds, setSlotCallbackIds] = useState<readonly string[]>([]);

  const client = useMemo(
    () =>
      createGuestBridgeClient({
        shellOrigin: origin,
        onInit: (msg) => {
          setInit(msg);
          setReady(true);
        },
        onSlotProps: (msg) => {
          setSlotProps(msg.props as Record<string, unknown>);
          setSlotCallbackIds(msg.callbacks ?? []);
        },
      }),
    [origin],
  );

  useEffect(() => {
    client.start();
    return () => client.stop();
  }, [client]);

  useEffect(() => {
    const report = () => client.resize(document.documentElement.scrollHeight);
    report();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(report) : undefined;
    ro?.observe(document.documentElement);
    return () => ro?.disconnect();
  }, [client]);

  const callSlotCallback = useCallback(
    (callbackId: string, args?: unknown[]) => client.callSlotCallback(callbackId, args),
    [client],
  );

  const contributions = useMemo(() => {
    const raw = init?.contributions;
    if (!raw) return {} as Record<string, readonly ContributionEntry[]>;
    return raw as Record<string, readonly ContributionEntry[]>;
  }, [init?.contributions]);

  const value: GuestContextValue = {
    appId: init?.appId,
    viewId: init?.viewId,
    params: (init?.params as Record<string, unknown> | undefined) ?? {},
    route: init?.route,
    ready,
    shellOrigin: origin,
    contributions,
    slotProps,
    slotCallbackIds,
    invoke: client.invoke,
    navigate: client.navigate,
    toast: client.toast,
    claimSlot: client.claimSlot,
    releaseSlot: client.releaseSlot,
    callSlotCallback,
  };

  return <GuestContext.Provider value={value}>{children}</GuestContext.Provider>;
}

export function useGuestContext(): GuestContextValue {
  const ctx = useContext(GuestContext);
  if (!ctx) throw new Error('useGuestContext requires GuestProvider');
  return ctx;
}
