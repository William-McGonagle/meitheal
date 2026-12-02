import {
  hostMsg,
  parseGuestToHost,
  type ContributionEntry,
  type GuestToHostMessage,
  type HostToGuestMessage,
} from './messages.js';

export interface HostBridgeHandlers {
  readonly onReady?: (source: MessageEventSource | null) => void;
  readonly onInvoke: (msg: {
    readonly correlationId: string;
    readonly contractId: string;
    readonly input?: unknown;
    readonly source: MessageEventSource | null;
    readonly origin: string;
  }) => Promise<{ ok: true; output?: unknown } | { ok: false; code: string; message: string }>;
  readonly onNavigate?: (route: string) => void;
  readonly onToast?: (message: string, tone?: string) => void;
  readonly onResize?: (heightPx: number, source: MessageEventSource | null) => void;
  readonly onSlot?: (slotId: string, action: 'claim' | 'release') => void;
}

export interface HostBridgeClientOptions {
  /**
   * Direct host-page iframe contentWindow (used for sendInit to the page).
   * Nested contribution frames are accepted by origin allowlist, not this reference.
   */
  readonly contentWindow: Window;
  /** Exact origin of the host-page iframe `src`. */
  readonly guestOrigin: string;
  /**
   * Extra origins allowed to speak as nested contribution guests (same port locally,
   * distinct app origins when hosted). Always includes `guestOrigin`.
   */
  readonly nestedGuestOrigins?: readonly string[];
  readonly handlers: HostBridgeHandlers;
}

function postTo(source: MessageEventSource | null, origin: string, msg: HostToGuestMessage): void {
  if (!source || !('postMessage' in source)) return;
  (source as Window).postMessage(msg, origin);
}

/**
 * Shell-side bridge. Validates guest origin on every message; replies to the sending frame
 * so nested contribution iframes can invoke through window.top.
 */
export function createHostBridgeClient(options: HostBridgeClientOptions): {
  readonly start: () => void;
  readonly stop: () => void;
  readonly sendInit: (init: {
    appId: string;
    viewId: string;
    params?: Record<string, unknown>;
    route?: string;
    contributions?: Record<string, readonly ContributionEntry[]>;
  }) => void;
  readonly sendError: (code: string, message: string) => void;
} {
  const hostOrigin = options.guestOrigin.replace(/\/$/, '');
  const allowed = new Set<string>([
    hostOrigin,
    ...(options.nestedGuestOrigins ?? []).map((o) => o.replace(/\/$/, '')),
  ]);

  const onMessage = (event: MessageEvent): void => {
    if (!allowed.has(event.origin.replace(/\/$/, ''))) return;
    const msg = parseGuestToHost(event.data);
    if (!msg) return;
    void handle(msg, event.source, event.origin);
  };

  async function handle(
    msg: GuestToHostMessage,
    source: MessageEventSource | null,
    origin: string,
  ): Promise<void> {
    switch (msg.type) {
      case 'ready':
        // Only the direct host-page frame should trigger page init; nested readies are
        // handled by the host guest `<Slot>`.
        if (source === options.contentWindow) {
          options.handlers.onReady?.(source);
        }
        return;
      case 'navigate':
        options.handlers.onNavigate?.(msg.route);
        return;
      case 'toast':
        options.handlers.onToast?.(msg.message, msg.tone);
        return;
      case 'resize':
        // Top-level host page resize only (nested resize stays inside host Slot).
        if (source === options.contentWindow) {
          options.handlers.onResize?.(msg.heightPx, source);
        }
        return;
      case 'slot':
        options.handlers.onSlot?.(msg.slotId, msg.action);
        return;
      case 'slotCallback':
        // Handled by host guest Slot, not the shell.
        return;
      case 'invoke': {
        try {
          const result = await options.handlers.onInvoke({
            correlationId: msg.correlationId,
            contractId: msg.contractId,
            ...(msg.input !== undefined ? { input: msg.input } : {}),
            source,
            origin,
          });
          if (result.ok) {
            postTo(
              source,
              origin,
              hostMsg('invokeOk', {
                correlationId: msg.correlationId,
                ...(result.output !== undefined ? { output: result.output } : {}),
              }),
            );
          } else {
            postTo(
              source,
              origin,
              hostMsg('invokeErr', {
                correlationId: msg.correlationId,
                error: { code: result.code, message: result.message },
              }),
            );
          }
        } catch (err) {
          postTo(
            source,
            origin,
            hostMsg('invokeErr', {
              correlationId: msg.correlationId,
              error: {
                code: 'INTERNAL',
                message: err instanceof Error ? err.message : String(err),
              },
            }),
          );
        }
        return;
      }
      default:
        return;
    }
  }

  return {
    start() {
      window.addEventListener('message', onMessage);
    },
    stop() {
      window.removeEventListener('message', onMessage);
    },
    sendInit(init) {
      options.contentWindow.postMessage(
        hostMsg('init', {
          appId: init.appId,
          viewId: init.viewId,
          ...(init.params !== undefined ? { params: init.params } : {}),
          ...(init.route !== undefined ? { route: init.route } : {}),
          ...(init.contributions !== undefined
            ? {
                contributions: Object.fromEntries(
                  Object.entries(init.contributions).map(([k, v]) => [k, [...v]]),
                ),
              }
            : {}),
        }),
        hostOrigin,
      );
    },
    sendError(code, message) {
      options.contentWindow.postMessage(hostMsg('error', { code, message }), hostOrigin);
    },
  };
}
