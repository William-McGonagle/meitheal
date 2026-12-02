import {
  guestMsg,
  parseHostToGuest,
  type GuestToHostMessage,
  type HostToGuestMessage,
} from './messages.js';

export interface GuestBridgeClientOptions {
  /** Expected shell origin (must match event.origin for shell messages). */
  readonly shellOrigin: string;
  /**
   * Origin of the embedding parent when this guest is nested inside another guest's `<Slot>`.
   * Defaults to `parentOrigin` query param, then `shellOrigin`.
   */
  readonly parentOrigin?: string;
  readonly onInit?: (msg: Extract<HostToGuestMessage, { type: 'init' }>) => void;
  readonly onSlotProps?: (msg: Extract<HostToGuestMessage, { type: 'slotProps' }>) => void;
  readonly onError?: (msg: Extract<HostToGuestMessage, { type: 'error' }>) => void;
}

function resolveParentOrigin(explicit?: string): string {
  if (explicit) return explicit;
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get('parentOrigin');
  if (fromQuery) return fromQuery;
  return params.get('shellOrigin') ?? window.location.origin;
}

function isNestedFrame(): boolean {
  try {
    return window.parent !== window && window.parent !== window.top;
  } catch {
    return true;
  }
}

/**
 * Guest-side bridge.
 * - Shell IO (invoke/navigate/toast) → `window.top` with `shellOrigin` (ADR-0012 nested slots).
 * - Ready / slotCallback / nested resize → `window.parent` with `parentOrigin`.
 * Never touches cookies or platform `/api/*`.
 */
export function createGuestBridgeClient(options: GuestBridgeClientOptions): {
  readonly start: () => void;
  readonly stop: () => void;
  readonly invoke: (contractId: string, input?: unknown) => Promise<unknown>;
  readonly navigate: (route: string) => void;
  readonly toast: (message: string, tone?: 'info' | 'success' | 'warning' | 'error') => void;
  readonly resize: (heightPx: number) => void;
  readonly claimSlot: (slotId: string) => void;
  readonly releaseSlot: (slotId: string) => void;
  readonly callSlotCallback: (callbackId: string, args?: unknown[]) => Promise<unknown>;
  readonly parentOrigin: string;
  readonly nested: boolean;
} {
  const parentOrigin = resolveParentOrigin(options.parentOrigin);
  const nested = isNestedFrame();
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let correlation = 0;
  let initialized = false;
  let readyTimer: ReturnType<typeof setInterval> | undefined;

  const shellWindow = (): Window => {
    try {
      return window.top ?? window;
    } catch {
      return window.parent;
    }
  };

  const postShell = (msg: GuestToHostMessage): void => {
    shellWindow().postMessage(msg, options.shellOrigin);
  };

  const postParent = (msg: GuestToHostMessage): void => {
    window.parent.postMessage(msg, parentOrigin);
  };

  const postReady = (): void => {
    if (initialized) return;
    postParent(guestMsg('ready', {}));
  };

  const onMessage = (event: MessageEvent): void => {
    const fromShell = event.origin === options.shellOrigin;
    const fromParent = event.origin === parentOrigin;
    if (!fromShell && !fromParent) return;

    const msg = parseHostToGuest(event.data);
    if (!msg) return;

    if (msg.type === 'init') {
      initialized = true;
      if (readyTimer !== undefined) {
        clearInterval(readyTimer);
        readyTimer = undefined;
      }
      options.onInit?.(msg);
      return;
    }
    if (msg.type === 'slotProps') {
      options.onSlotProps?.(msg);
      return;
    }
    if (msg.type === 'error') {
      options.onError?.(msg);
      return;
    }
    if (msg.type === 'invokeOk' || msg.type === 'slotCallbackResult') {
      const waiter = pending.get(msg.correlationId);
      if (!waiter) return;
      pending.delete(msg.correlationId);
      if (msg.type === 'slotCallbackResult') {
        if (msg.ok) waiter.resolve(msg.result);
        else {
          waiter.reject(
            new Error(`${msg.error?.code ?? 'CALLBACK'}: ${msg.error?.message ?? 'failed'}`),
          );
        }
        return;
      }
      waiter.resolve(msg.output);
      return;
    }
    if (msg.type === 'invokeErr') {
      const waiter = pending.get(msg.correlationId);
      if (!waiter) return;
      pending.delete(msg.correlationId);
      waiter.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
    }
  };

  return {
    parentOrigin,
    nested,
    start() {
      window.addEventListener('message', onMessage);
      postReady();
      const startedAt = Date.now();
      readyTimer = setInterval(() => {
        if (initialized || Date.now() - startedAt > 15_000) {
          if (readyTimer !== undefined) {
            clearInterval(readyTimer);
            readyTimer = undefined;
          }
          return;
        }
        postReady();
      }, 250);
    },
    stop() {
      window.removeEventListener('message', onMessage);
      if (readyTimer !== undefined) {
        clearInterval(readyTimer);
        readyTimer = undefined;
      }
      for (const [, w] of pending) w.reject(new Error('GUEST_BRIDGE_CLOSED'));
      pending.clear();
    },
    invoke(contractId, input) {
      const correlationId = `g-${++correlation}`;
      return new Promise((resolve, reject) => {
        pending.set(correlationId, { resolve, reject });
        postShell(
          guestMsg('invoke', {
            correlationId,
            contractId,
            ...(input !== undefined ? { input } : {}),
          }),
        );
      });
    },
    navigate(route) {
      postShell(guestMsg('navigate', { route }));
    },
    toast(message, tone) {
      postShell(guestMsg('toast', { message, ...(tone !== undefined ? { tone } : {}) }));
    },
    resize(heightPx) {
      const msg = guestMsg('resize', { heightPx });
      if (nested) postParent(msg);
      else postShell(msg);
    },
    claimSlot(slotId) {
      postShell(guestMsg('slot', { slotId, action: 'claim' }));
    },
    releaseSlot(slotId) {
      postShell(guestMsg('slot', { slotId, action: 'release' }));
    },
    callSlotCallback(callbackId, args) {
      const correlationId = `cb-${++correlation}`;
      return new Promise((resolve, reject) => {
        pending.set(correlationId, { resolve, reject });
        postParent(
          guestMsg('slotCallback', {
            correlationId,
            callbackId,
            ...(args !== undefined ? { args } : {}),
          }),
        );
      });
    },
  };
}

/** Build a nested contribution iframe URL with shell + parent origins. */
export function contributionGuestUrl(input: {
  readonly baseGuestUrl: string;
  readonly shellOrigin: string;
  readonly parentOrigin: string;
}): string {
  const u = new URL(
    input.baseGuestUrl,
    typeof window !== 'undefined' ? window.location.href : 'http://local/',
  );
  u.searchParams.set('shellOrigin', input.shellOrigin);
  u.searchParams.set('parentOrigin', input.parentOrigin);
  return u.toString();
}
