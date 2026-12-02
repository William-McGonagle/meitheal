/**
 * Framework-free remote UI session client.
 * Applies protocol patches, enforces sequence numbers, serializes actions,
 * debounces inputChange, and retries network errors with the same correlation id.
 */

import { newId, type CorrelationId } from '@meitheal/contracts';
import {
  applyPatch,
  checkStateVersion,
  isInternalRoute,
  validateUiTree,
  type UiNode,
  type UiPatch,
} from '@meitheal/ui-protocol';
import {
  isSessionExpiredError,
  RemoteUiTransportError,
  type RemoteUiActionResult,
  type RemoteUiMountRequest,
  type RemoteUiTransport,
} from './transport';
import type {
  NavigatePayload,
  RemoteUiHostEvent,
  RemoteUiSessionSnapshot,
  ToastPayload,
} from './types';

export const DEFAULT_INPUT_DEBOUNCE_MS = 150;
export const DEFAULT_MAX_ACTION_QUEUE = 32;
export const DEFAULT_MAX_NETWORK_RETRIES = 2;

export interface RemoteUiSessionOptions {
  readonly transport: RemoteUiTransport;
  readonly inputDebounceMs?: number;
  readonly maxActionQueue?: number;
  readonly maxNetworkRetries?: number;
  readonly now?: () => number;
  readonly createCorrelationId?: () => CorrelationId;
  readonly onChange?: (snapshot: RemoteUiSessionSnapshot) => void;
  readonly onNavigate?: (payload: NavigatePayload) => void;
  readonly onToast?: (payload: ToastPayload) => void;
  /** When sequence gaps and no snapshot is provided, request a remount. */
  readonly onNeedsResync?: () => void;
}

type QueuedEvent = {
  readonly event: RemoteUiHostEvent;
  readonly correlationId: CorrelationId;
};

export class RemoteUiSessionClient {
  private readonly transport: RemoteUiTransport;
  private readonly inputDebounceMs: number;
  private readonly maxActionQueue: number;
  private readonly maxNetworkRetries: number;
  private readonly now: () => number;
  private readonly createCorrelationId: () => CorrelationId;
  private readonly onChange: ((snapshot: RemoteUiSessionSnapshot) => void) | undefined;
  private readonly onNavigate: ((payload: NavigatePayload) => void) | undefined;
  private readonly onToast: ((payload: ToastPayload) => void) | undefined;
  private readonly onNeedsResync: (() => void) | undefined;

  private sessionId: string | undefined;
  private sequence = 0;
  private tree: UiNode | undefined;
  private status: RemoteUiSessionSnapshot['status'] = 'idle';
  private errorMessage: string | undefined;
  private lastToast: ToastPayload | undefined;
  private formValues: Record<string, unknown> = {};
  private queue: QueuedEvent[] = [];
  private actionInFlight = false;
  private disposed = false;
  private inputTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private mountKey: RemoteUiMountRequest | undefined;

  constructor(options: RemoteUiSessionOptions) {
    this.transport = options.transport;
    this.inputDebounceMs = options.inputDebounceMs ?? DEFAULT_INPUT_DEBOUNCE_MS;
    this.maxActionQueue = options.maxActionQueue ?? DEFAULT_MAX_ACTION_QUEUE;
    this.maxNetworkRetries = options.maxNetworkRetries ?? DEFAULT_MAX_NETWORK_RETRIES;
    this.now = options.now ?? (() => Date.now());
    this.createCorrelationId = options.createCorrelationId ?? (() => newId('cor'));
    this.onChange = options.onChange;
    this.onNavigate = options.onNavigate;
    this.onToast = options.onToast;
    this.onNeedsResync = options.onNeedsResync;
  }

  getSnapshot(): RemoteUiSessionSnapshot {
    return {
      sessionId: this.sessionId,
      sequence: this.sequence,
      tree: this.tree,
      status: this.status,
      errorMessage: this.errorMessage,
      lastToast: this.lastToast,
      formValues: { ...this.formValues },
      queueLength: this.queue.length,
      actionInFlight: this.actionInFlight,
    };
  }

  async mount(request: RemoteUiMountRequest): Promise<void> {
    if (this.disposed) return;
    this.mountKey = request;
    this.status = 'mounting';
    this.errorMessage = undefined;
    this.emit();
    try {
      const result = await this.transport.mount(request);
      if (this.disposed) return;
      const validation = validateUiTree(result.tree);
      if (!validation.ok) {
        this.status = 'error';
        this.errorMessage = validation.diagnostics[0]?.message ?? 'Invalid mount tree';
        this.emit();
        return;
      }
      this.sessionId = result.sessionId;
      this.sequence = result.sequence;
      this.tree = result.tree;
      this.formValues = {};
      this.queue = [];
      this.status = 'ready';
      this.errorMessage = undefined;
      this.emit();
    } catch (error) {
      if (this.disposed) return;
      this.status = 'error';
      this.errorMessage = error instanceof Error ? error.message : String(error);
      this.emit();
    }
  }

  /** Remount using the last mount request (expired session recovery). */
  async remount(): Promise<void> {
    if (this.mountKey === undefined) {
      this.status = 'error';
      this.errorMessage = 'Nothing to remount';
      this.emit();
      return;
    }
    if (this.sessionId !== undefined) {
      try {
        await this.transport.unmount({ sessionId: this.sessionId });
      } catch {
        /* best-effort */
      }
    }
    this.sessionId = undefined;
    this.sequence = 0;
    this.tree = undefined;
    await this.mount(this.mountKey);
  }

  async unmount(): Promise<void> {
    this.clearInputTimers();
    this.queue = [];
    const id = this.sessionId;
    this.sessionId = undefined;
    this.tree = undefined;
    this.status = 'unmounted';
    this.actionInFlight = false;
    this.emit();
    if (id !== undefined) {
      try {
        await this.transport.unmount({ sessionId: id });
      } catch {
        /* best-effort on view exit */
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearInputTimers();
    this.queue = [];
    void this.unmount();
  }

  setFormValue(name: string, value: unknown): void {
    this.formValues = { ...this.formValues, [name]: value };
    this.emit();
  }

  getFormValues(): Readonly<Record<string, unknown>> {
    return this.formValues;
  }

  /**
   * Debounced inputChange. Local form state updates immediately;
   * the wire event is delayed and coalesced per field name.
   */
  notifyInputChange(nodeId: string, name: string, value: unknown): void {
    if (this.status !== 'ready' || this.disposed) return;
    this.setFormValue(name, value);
    const existing = this.inputTimers.get(name);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.inputTimers.delete(name);
      this.enqueue({
        type: 'inputChange',
        nodeId,
        name,
        value,
      });
    }, this.inputDebounceMs);
    this.inputTimers.set(name, timer);
  }

  enqueueAction(event: RemoteUiHostEvent): void {
    if (this.status !== 'ready' || this.disposed) return;
    this.enqueue(event);
  }

  /** Apply a patch locally (also used by tests). Returns false on failure. */
  applyLocalPatch(patch: UiPatch, incomingSequence: number): boolean {
    return this.acceptServerUpdate({
      sequence: incomingSequence,
      patches: patch,
    });
  }

  applyLocalSnapshot(tree: UiNode, incomingSequence: number): boolean {
    return this.acceptServerUpdate({
      sequence: incomingSequence,
      snapshot: tree,
    });
  }

  private enqueue(event: RemoteUiHostEvent): void {
    if (this.queue.length >= this.maxActionQueue) {
      this.errorMessage = `Action queue full (max ${this.maxActionQueue})`;
      this.emit();
      return;
    }
    this.queue.push({
      event,
      correlationId: this.createCorrelationId(),
    });
    this.emit();
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.actionInFlight || this.disposed) return;
    const next = this.queue[0];
    if (next === undefined) return;
    if (this.sessionId === undefined || this.status !== 'ready') return;

    this.actionInFlight = true;
    this.emit();

    try {
      const result = await this.sendWithRetry(next);
      if (this.disposed) return;
      this.queue.shift();
      this.acceptServerUpdate(result);
    } catch (error) {
      if (this.disposed) return;
      if (isSessionExpiredError(error)) {
        this.status = 'expired';
        this.errorMessage = error instanceof Error ? error.message : 'Session expired';
        this.queue = [];
        this.emit();
        return;
      }
      this.queue.shift();
      this.status = 'error';
      this.errorMessage = error instanceof Error ? error.message : String(error);
      this.emit();
    } finally {
      this.actionInFlight = false;
      this.emit();
      if (!this.disposed && this.queue.length > 0 && this.status === 'ready') {
        void this.drain();
      }
    }
  }

  private async sendWithRetry(item: QueuedEvent): Promise<RemoteUiActionResult> {
    const sessionId = this.sessionId;
    if (sessionId === undefined) {
      throw new RemoteUiTransportError('No session', false);
    }
    let attempt = 0;
    // Replay-safe: the SAME correlation id is reused on every network retry.
    const correlationId = item.correlationId;
    for (;;) {
      try {
        return await this.transport.action({
          sessionId,
          correlationId,
          sequence: this.sequence,
          event: item.event,
        });
      } catch (error) {
        const retryable =
          error instanceof RemoteUiTransportError ? error.retryable : error instanceof TypeError;
        attempt += 1;
        if (!retryable || attempt > this.maxNetworkRetries) throw error;
        // Same correlationId on retry — intentionally no newId here.
      }
    }
  }

  /**
   * Sequence rules:
   * - stale / duplicate (incoming <= last) → ignore
   * - gap (incoming > last + 1) without snapshot → resync
   * - consecutive or snapshot → apply
   */
  private acceptServerUpdate(result: RemoteUiActionResult): boolean {
    const check = checkStateVersion(this.sequence, result.sequence);
    if (!check.ok) {
      // stale / duplicate / invalid — ignore without erroring the session
      return false;
    }

    const gap = result.sequence > this.sequence + 1;
    // Invoke effects advance the child stateVersion more than once per host action; the
    // runner merges those patches into one response. Accept the jump when patches (or a
    // snapshot) are present — only bare ACKs with a gap need a resync.
    if (gap && result.snapshot === undefined && result.patches === undefined) {
      this.status = 'resync';
      this.errorMessage = `Sequence gap: have ${this.sequence}, got ${result.sequence}`;
      this.emit();
      this.onNeedsResync?.();
      return false;
    }

    if (result.snapshot !== undefined) {
      const validation = validateUiTree(result.snapshot);
      if (!validation.ok) {
        this.status = 'error';
        this.errorMessage = validation.diagnostics[0]?.message ?? 'Invalid snapshot';
        this.emit();
        return false;
      }
      this.tree = result.snapshot;
      this.sequence = result.sequence;
      if (this.status === 'resync') this.status = 'ready';
      this.errorMessage = undefined;
    } else if (result.patches !== undefined) {
      if (this.tree === undefined) {
        this.status = 'error';
        this.errorMessage = 'Cannot apply patch without a tree';
        this.emit();
        return false;
      }
      const applied = applyPatch(this.tree, result.patches);
      if (!applied.ok || applied.tree === undefined) {
        this.status = 'error';
        this.errorMessage = applied.diagnostics[0]?.message ?? 'Patch failed';
        this.emit();
        return false;
      }
      this.tree = applied.tree;
      this.sequence = result.sequence;
      this.errorMessage = undefined;
    } else {
      // ACK-only (e.g. toast/navigate without tree mutation)
      this.sequence = result.sequence;
    }

    if (result.toast !== undefined) {
      this.lastToast = result.toast;
      this.onToast?.(result.toast);
    }
    if (result.navigate !== undefined) {
      if (isInternalRoute(result.navigate.route)) {
        this.onNavigate?.(result.navigate);
      }
      // External / unsafe routes are dropped — host owns navigation.
    }

    if (this.status === 'resync') this.status = 'ready';
    this.emit();
    return true;
  }

  private clearInputTimers(): void {
    for (const timer of this.inputTimers.values()) clearTimeout(timer);
    this.inputTimers.clear();
  }

  private emit(): void {
    this.onChange?.(this.getSnapshot());
  }
}

/** Pure helper exported for tests: classify an incoming sequence. */
export function classifySequence(
  lastAccepted: number,
  incoming: number,
): 'apply' | 'stale' | 'duplicate' | 'gap' | 'invalid' {
  const check = checkStateVersion(lastAccepted, incoming);
  if (!check.ok) return check.reason ?? 'invalid';
  if (incoming > lastAccepted + 1) return 'gap';
  return 'apply';
}

export function createCorrelationId(): CorrelationId {
  return newId('cor');
}

/** Used by tests to advance fake timers if needed — exposes debounce keying. */
export function inputDebounceKey(nodeId: string, name: string): string {
  return `${nodeId}::${name}`;
}
