import type { ErrorCode, JsonValue, WireError } from '@meitheal/contracts';
import type { Expr } from './expression.js';

export type DiagnosticSeverity = 'error' | 'warning';

export interface WorkflowDiagnostic {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly severity: DiagnosticSeverity;
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly diagnostics: readonly WorkflowDiagnostic[];
}

export type StepKind =
  | 'invoke'
  | 'emit'
  | 'wait'
  | 'waitForEvent'
  | 'approve'
  | 'branch'
  | 'parallel'
  | 'map'
  | 'setVariable'
  | 'fail'
  | 'succeed';

export type RetryBackoff =
  | { readonly strategy: 'fixed'; readonly delayMs: number }
  | {
      readonly strategy: 'exponential';
      readonly initialDelayMs: number;
      readonly maxDelayMs: number;
      readonly multiplier: number;
    };

export interface RetryPolicyIR {
  readonly maxAttempts: number;
  readonly backoff: RetryBackoff;
  readonly retryableCodes: readonly ErrorCode[];
}

export type OnErrorIR =
  | { readonly action: 'goto'; readonly stepId: string }
  | { readonly action: 'fail' }
  | { readonly action: 'continue'; readonly next?: string };

export interface StepCommonIR {
  readonly id: string;
  readonly name?: string;
  readonly retry?: RetryPolicyIR;
  readonly timeoutMs?: number;
  readonly onError?: OnErrorIR;
  readonly idempotencyKey?: Expr;
}

export type TriggerIR =
  | {
      readonly kind: 'event';
      readonly eventContractId: string;
      readonly versionRange: string;
    }
  | { readonly kind: 'manual' }
  | { readonly kind: 'schedule'; readonly cron: string; readonly timezone?: string };

export interface InputSchemaRefIR {
  readonly id: string;
  readonly versionRange?: string;
}

export type ApproveOnDenyIR =
  { readonly action: 'fail' } | { readonly action: 'goto'; readonly stepId: string };

export type StepIR = StepCommonIR &
  (
    | {
        readonly kind: 'invoke';
        readonly functionId: string;
        readonly versionRange: string;
        readonly input: Expr;
        readonly next?: string;
        /** Stable step id run in LIFO order when the run fails after this step succeeded. */
        readonly compensate?: string;
      }
    | {
        readonly kind: 'emit';
        readonly eventContractId: string;
        readonly versionRange: string;
        readonly payload: Expr;
        readonly next?: string;
        readonly compensate?: string;
      }
    | {
        readonly kind: 'wait';
        readonly durationMs?: number;
        readonly until?: Expr;
        readonly next?: string;
      }
    | {
        readonly kind: 'waitForEvent';
        readonly eventContractId: string;
        readonly versionRange: string;
        readonly correlation: Expr;
        readonly timeoutMs: number;
        readonly next?: string;
      }
    | {
        readonly kind: 'approve';
        readonly message?: Expr;
        readonly timeoutMs?: number;
        readonly next?: string;
        readonly onDeny?: ApproveOnDenyIR;
      }
    | {
        readonly kind: 'branch';
        readonly cases: readonly { readonly condition: Expr; readonly goto: string }[];
        readonly else?: string;
      }
    | {
        readonly kind: 'parallel';
        readonly branches: readonly string[];
        readonly join: 'all' | 'any';
        readonly next?: string;
      }
    | {
        readonly kind: 'map';
        readonly items: Expr;
        readonly itemVar: string;
        readonly indexVar?: string;
        /** Sequential body steps executed for each item. */
        readonly body: readonly string[];
        readonly next?: string;
      }
    | {
        readonly kind: 'setVariable';
        readonly variable: string;
        readonly value: Expr;
        readonly next?: string;
      }
    | {
        readonly kind: 'fail';
        readonly code?: ErrorCode;
        readonly message?: string;
      }
    | {
        readonly kind: 'succeed';
        readonly output?: Expr;
      }
  );

/** One parallel branch tip (root may differ from tip when the branch is a chain or nested parallel). */
export interface ParallelBranchState {
  readonly root: string;
  readonly tip: string;
  readonly status: 'pending' | 'succeeded' | 'failed' | 'skipped';
}

export interface CompensationFrame {
  readonly stepId: string;
  readonly compensateStepId: string;
}

/**
 * Canonical workflow IR — plain JSON-serializable, no functions.
 *
 * ## Loop policy
 * Static control-flow cycles among steps are **rejected**. Iteration is only via
 * bounded `map` (≤ MAX_MAP_ITEMS). The interpreter also enforces MAX_STEP_VISITS
 * per step as defense-in-depth.
 *
 * ## Order semantics
 * - `steps` are sorted by stable `id` in published IR (declaration order is not semantic).
 * - `triggers`, branch `cases`, parallel `branches`, and map `body` preserve order.
 */
export interface WorkflowIR {
  readonly id: string;
  readonly version: string;
  readonly triggers: readonly TriggerIR[];
  readonly inputSchemaRef?: InputSchemaRefIR;
  readonly entry: string;
  readonly steps: readonly StepIR[];
}

/** Per-step runtime status in a run. */
export type StepRunStatus =
  'pending' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';

export type RunStatus = 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';

export interface StepRunState {
  readonly status: StepRunStatus;
  readonly attempt: number;
  readonly visits: number;
  readonly output?: JsonValue;
  readonly error?: WireError;
  readonly startedAt?: number;
  readonly finishedAt?: number;
}

export type WaitingKind =
  | {
      readonly kind: 'timer';
      readonly stepId: string;
      readonly at: number;
    }
  | {
      readonly kind: 'event';
      readonly stepId: string;
      readonly eventContractId: string;
      readonly timeoutAt: number;
      readonly correlation: JsonValue;
    }
  | {
      readonly kind: 'invoke';
      readonly stepId: string;
      readonly timeoutAt?: number;
    }
  | {
      readonly kind: 'emit';
      readonly stepId: string;
    }
  | {
      readonly kind: 'approval';
      readonly stepId: string;
      readonly message?: JsonValue;
      readonly timeoutAt?: number;
    }
  | {
      readonly kind: 'parallel';
      readonly stepId: string;
      readonly join: 'all' | 'any';
      readonly branches: readonly ParallelBranchState[];
    }
  | {
      readonly kind: 'map';
      readonly stepId: string;
      readonly items: readonly JsonValue[];
      readonly index: number;
      readonly bodyIndex: number;
      readonly results: readonly JsonValue[];
    }
  | {
      readonly kind: 'compensate';
      readonly stepId: string;
      readonly frames: readonly CompensationFrame[];
      readonly index: number;
      readonly cause: WireError;
    };

export interface HistoryEntry {
  readonly cursor: number;
  readonly at: number;
  readonly eventType: string;
  readonly eventId: string;
  readonly stepId?: string;
  readonly detail?: string;
}

/**
 * JSON-serializable durable run state.
 * Hosts persist this; the portable reducer never touches IO.
 */
export interface WorkflowRunState {
  readonly status: RunStatus;
  readonly workflowId: string;
  readonly workflowVersion: string;
  readonly input: JsonValue;
  readonly vars: Readonly<Record<string, JsonValue>>;
  readonly steps: Readonly<Record<string, StepRunState>>;
  /** Currently scheduled / in-flight step ids (usually 0–1 outside parallel). */
  readonly active: readonly string[];
  readonly waiting?: WaitingKind;
  readonly processedEventIds: readonly string[];
  readonly historyCursor: number;
  readonly history: readonly HistoryEntry[];
  readonly error?: WireError;
  readonly result?: JsonValue;
  /** Optional jitter seed for deterministic retry jitter (reserved; default no jitter). */
  readonly retrySeed?: number;
  /** Succeeded invoke/emit steps that declared `compensate`, newest last (LIFO on failure). */
  readonly compensationStack: readonly CompensationFrame[];
}

export type WorkflowEffect =
  | {
      readonly type: 'invokeFunction';
      readonly stepId: string;
      readonly functionId: string;
      readonly versionRange: string;
      readonly input: JsonValue;
      readonly idempotencyKey?: string;
      readonly attempt: number;
    }
  | {
      readonly type: 'emitEvent';
      readonly stepId: string;
      readonly eventContractId: string;
      readonly versionRange: string;
      readonly payload: JsonValue;
      readonly idempotencyKey?: string;
    }
  | {
      readonly type: 'scheduleTimer';
      readonly stepId: string;
      readonly at: number;
    }
  | {
      readonly type: 'awaitEvent';
      readonly stepId: string;
      readonly eventContractId: string;
      readonly versionRange: string;
      readonly correlation: JsonValue;
      readonly timeoutAt: number;
    }
  | {
      readonly type: 'requestApproval';
      readonly stepId: string;
      readonly message?: JsonValue;
      readonly timeoutAt?: number;
    }
  | {
      readonly type: 'complete';
      readonly result?: JsonValue;
    }
  | {
      readonly type: 'fail';
      readonly error: WireError;
    };

export type WorkflowEvent =
  | {
      readonly type: 'start';
      readonly id: string;
      readonly input?: JsonValue;
    }
  | {
      readonly type: 'stepSucceeded';
      readonly id: string;
      readonly stepId: string;
      readonly output?: JsonValue;
    }
  | {
      readonly type: 'stepFailed';
      readonly id: string;
      readonly stepId: string;
      readonly error: WireError;
    }
  | {
      readonly type: 'timerFired';
      readonly id: string;
      readonly stepId: string;
    }
  | {
      readonly type: 'eventReceived';
      readonly id: string;
      readonly stepId: string;
      readonly eventContractId: string;
      readonly payload: JsonValue;
    }
  | {
      readonly type: 'approvalResolved';
      readonly id: string;
      readonly stepId: string;
      readonly decision: 'approved' | 'denied';
      readonly actorUserId?: string;
      readonly comment?: string;
    }
  | {
      readonly type: 'cancel';
      readonly id: string;
      readonly reason?: string;
    };

export interface AdvanceResult {
  readonly state: WorkflowRunState;
  readonly effects: readonly WorkflowEffect[];
}

export interface MigrateRunStateResult {
  readonly compatible: boolean;
  readonly state?: WorkflowRunState;
  readonly reasons: readonly string[];
}
