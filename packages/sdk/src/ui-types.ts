/**
 * Portable remote-UI transport types (Phase 10).
 * Wire shapes for shell ↔ runner; no Node or runner imports.
 */

import type { JsonValue } from '@meitheal/contracts';

/** Discoverable mountable view from an active release the actor may read. */
export interface UiViewDescriptor {
  readonly appId: string;
  readonly viewId: string;
  readonly title: string;
  readonly navLabel?: string;
}

export interface UiMountRequest {
  readonly appId: string;
  readonly viewId: string;
  readonly route?: string;
  readonly params?: JsonValue;
}

export interface UiMountResponse {
  readonly sessionId: string;
  readonly protocolVersion: string;
  readonly sequence: number;
  readonly tree: JsonValue;
}

/**
 * Host → app event carried in {@link UiActionRequest.event}.
 * Matches `@meitheal/ui-protocol` host action / inputChange (formSubmit is modeled as action+formState).
 */
export type UiHostEvent =
  | {
      readonly type: 'action';
      readonly correlationId: string;
      readonly actionId: string;
      readonly args?: JsonValue;
      readonly formState?: { readonly [key: string]: JsonValue };
      readonly stateVersion: number;
    }
  | {
      readonly type: 'inputChange';
      readonly correlationId: string;
      readonly nodeId: string;
      readonly name: string;
      readonly value: JsonValue;
      readonly stateVersion: number;
    };

export interface UiActionRequest {
  readonly sessionId: string;
  readonly correlationId: string;
  readonly sequence: number;
  readonly event: UiHostEvent;
}

export interface UiToastPayload {
  readonly message: string;
  readonly tone?: string;
}

export interface UiActionResponse {
  readonly sequence: number;
  readonly patches?: JsonValue;
  readonly snapshot?: JsonValue;
  readonly toast?: UiToastPayload;
  readonly navigate?: string;
}

export interface UiUnmountRequest {
  readonly sessionId: string;
}
