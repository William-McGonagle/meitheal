import type { ActionRef, ToneToken, UiNode } from '@meitheal/ui-protocol';
import type { ArtifactImageResolver } from './images';

/** Host → app interaction events the session client sends over transport. */
export type RemoteUiHostEvent =
  | {
      readonly type: 'action';
      readonly actionId: string;
      readonly args?: unknown;
      readonly formState?: Record<string, unknown>;
    }
  | {
      readonly type: 'inputChange';
      readonly nodeId: string;
      readonly name: string;
      readonly value: unknown;
    }
  | {
      readonly type: 'formSubmit';
      readonly actionId: string;
      readonly formState: Record<string, unknown>;
    };

export interface RemoteUiHostHandlers {
  /** Fire a named action (button click, tab change, dialog close, …). */
  readonly onAction: (ref: ActionRef, formState?: Record<string, unknown>) => void;
  /** Local input change (debounced upstream by the session client). */
  readonly onInputChange: (nodeId: string, name: string, value: unknown) => void;
  /** Form submit → action with form state. */
  readonly onFormSubmit: (ref: ActionRef, formState: Record<string, unknown>) => void;
  /** Host-owned internal navigation only. */
  readonly onNavigate: (route: string) => void;
  /** Resolve artifact images to host URLs. */
  readonly resolveArtifactImage?: ArtifactImageResolver;
  /** Report renderer-level safety errors (unknown type/prop). */
  readonly onRenderError?: (message: string, path: string) => void;
  /** Current local form/input values (node name → value). */
  readonly formValues: Readonly<Record<string, unknown>>;
}

export interface RemoteUiRenderReport {
  readonly errors: readonly { readonly path: string; readonly message: string }[];
}

export type ToastPayload = {
  readonly message: string;
  readonly tone?: ToneToken;
};

export type NavigatePayload = {
  readonly route: string;
};

/** Snapshot of session client state for React bindings / tests. */
export type RemoteUiSessionSnapshot = {
  readonly sessionId: string | undefined;
  readonly sequence: number;
  readonly tree: UiNode | undefined;
  readonly status: 'idle' | 'mounting' | 'ready' | 'error' | 'expired' | 'resync' | 'unmounted';
  readonly errorMessage: string | undefined;
  readonly lastToast: ToastPayload | undefined;
  readonly formValues: Readonly<Record<string, unknown>>;
  readonly queueLength: number;
  readonly actionInFlight: boolean;
};
