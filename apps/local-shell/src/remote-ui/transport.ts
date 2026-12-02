/**
 * Typed transport for remote UI sessions. Production binding lives in api.ts;
 * tests inject a fake implementing this interface.
 */

import type { UiNode, UiPatch } from '@meitheal/ui-protocol';
import type { NavigatePayload, RemoteUiHostEvent, ToastPayload } from './types';

export interface RemoteUiViewSummary {
  readonly appId: string;
  readonly viewId: string;
  readonly title: string;
  readonly navLabel?: string;
  readonly route?: string;
  readonly implementsInterface?: string;
  readonly uiMode?: 'protocol' | 'react-guest';
  readonly version?: string;
  readonly guestUrl?: string;
}

export interface RemoteUiMountRequest {
  readonly appId: string;
  readonly viewId: string;
  readonly route?: string;
  readonly params?: unknown;
}

export interface RemoteUiMountResult {
  readonly sessionId: string;
  readonly protocolVersion: string;
  readonly sequence: number;
  readonly tree: UiNode;
}

export interface RemoteUiActionRequest {
  readonly sessionId: string;
  readonly correlationId: string;
  readonly sequence: number;
  readonly event: RemoteUiHostEvent;
}

export interface RemoteUiActionResult {
  readonly sequence: number;
  readonly patches?: UiPatch;
  readonly snapshot?: UiNode;
  readonly toast?: ToastPayload;
  readonly navigate?: NavigatePayload;
}

export interface RemoteUiTransport {
  listViews(): Promise<{ views: RemoteUiViewSummary[] }>;
  mount(body: RemoteUiMountRequest): Promise<RemoteUiMountResult>;
  action(body: RemoteUiActionRequest): Promise<RemoteUiActionResult>;
  unmount(body: { sessionId: string }): Promise<void>;
}

/** Network-ish failure that may be retried with the same correlation id. */
export class RemoteUiTransportError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly code?: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'RemoteUiTransportError';
  }
}

export function isSessionExpiredError(error: unknown): boolean {
  if (error instanceof RemoteUiTransportError) {
    if (error.code === 'SESSION_EXPIRED' || error.code === 'UI_SESSION_EXPIRED') return true;
    if (error.status === 410 || error.status === 404) return true;
  }
  return false;
}
