import { canonicalize, isJsonValue, type JsonValue, type WireError } from '@meitheal/contracts';
import { evalExpr, type Expr, type ExprEvalContext } from './expression.js';
import {
  MAX_HISTORY,
  MAX_MAP_ITEMS,
  MAX_PROCESSED_EVENT_IDS,
  MAX_STEP_VISITS,
  MAX_VARIABLES,
} from './limits.js';
import type {
  AdvanceResult,
  CompensationFrame,
  HistoryEntry,
  ParallelBranchState,
  RetryPolicyIR,
  StepIR,
  StepRunState,
  WaitingKind,
  WorkflowEffect,
  WorkflowEvent,
  WorkflowIR,
  WorkflowRunState,
} from './types.js';

function stepById(ir: WorkflowIR): Map<string, StepIR> {
  const m = new Map<string, StepIR>();
  for (const s of ir.steps) m.set(s.id, s);
  return m;
}

function emptyStepState(): StepRunState {
  return { status: 'pending', attempt: 0, visits: 0 };
}

/** Create initial run state (status running, no steps started). Feed a `start` event to begin. */
export function createRunState(
  ir: WorkflowIR,
  input: JsonValue = {},
  options?: { retrySeed?: number },
): WorkflowRunState {
  const steps: Record<string, StepRunState> = {};
  for (const s of ir.steps) {
    steps[s.id] = emptyStepState();
  }
  const state: WorkflowRunState = {
    status: 'running',
    workflowId: ir.id,
    workflowVersion: ir.version,
    input: isJsonValue(input) ? input : {},
    vars: {},
    steps,
    active: [],
    processedEventIds: [],
    historyCursor: 0,
    history: [],
    compensationStack: [],
  };
  if (options?.retrySeed !== undefined) {
    return { ...state, retrySeed: options.retrySeed };
  }
  return state;
}

function cloneState(state: WorkflowRunState): WorkflowRunState {
  return JSON.parse(canonicalize(state)) as WorkflowRunState;
}

function pushHistory(
  state: WorkflowRunState,
  at: number,
  eventType: string,
  eventId: string,
  stepId?: string,
  detail?: string,
): WorkflowRunState {
  const entry: HistoryEntry = {
    cursor: state.historyCursor + 1,
    at,
    eventType,
    eventId,
  };
  if (stepId !== undefined) (entry as { stepId?: string }).stepId = stepId;
  if (detail !== undefined) (entry as { detail?: string }).detail = detail;
  let history = [...state.history, entry];
  if (history.length > MAX_HISTORY) {
    history = history.slice(history.length - MAX_HISTORY);
  }
  return {
    ...state,
    historyCursor: entry.cursor,
    history,
  };
}

function rememberEvent(state: WorkflowRunState, eventId: string): WorkflowRunState {
  let ids = [...state.processedEventIds, eventId];
  if (ids.length > MAX_PROCESSED_EVENT_IDS) {
    ids = ids.slice(ids.length - MAX_PROCESSED_EVENT_IDS);
  }
  return { ...state, processedEventIds: ids };
}

function alreadyProcessed(state: WorkflowRunState, eventId: string): boolean {
  return state.processedEventIds.includes(eventId);
}

function evalCtx(state: WorkflowRunState, event?: JsonValue): ExprEvalContext {
  const ctx: ExprEvalContext = {
    input: state.input,
    vars: state.vars,
    event,
    steps: state.steps,
  };
  return ctx;
}

function evalRequired(
  expr: Expr,
  state: WorkflowRunState,
  event?: JsonValue,
): { ok: true; value: JsonValue } | { ok: false; error: WireError } {
  const r = evalExpr(expr, evalCtx(state, event));
  if (!r.ok) {
    return {
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: r.message,
        retryable: false,
      },
    };
  }
  const v = r.value === undefined ? null : r.value;
  if (!isJsonValue(v)) {
    return {
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'expression produced non-JSON',
        retryable: false,
      },
    };
  }
  return { ok: true, value: v };
}

function updateStep(
  state: WorkflowRunState,
  stepId: string,
  patch: Partial<StepRunState>,
): WorkflowRunState {
  const prev = state.steps[stepId] ?? emptyStepState();
  return {
    ...state,
    steps: {
      ...state.steps,
      [stepId]: { ...prev, ...patch },
    },
  };
}

/** Stash parallel/map parent progress on the parent step output when a child goes async. */
function stashParentProgress(
  state: WorkflowRunState,
  parentWaiting: WaitingKind | undefined,
): WorkflowRunState {
  if (!parentWaiting || (parentWaiting.kind !== 'map' && parentWaiting.kind !== 'parallel')) {
    return state;
  }
  return updateStep(state, parentWaiting.stepId, {
    status: 'waiting',
    output: { __parentWaiting: parentWaiting } as unknown as JsonValue,
  });
}

function restoreParentWaiting(state: WorkflowRunState): WaitingKind | undefined {
  if (state.waiting?.kind === 'map' || state.waiting?.kind === 'parallel') {
    return state.waiting;
  }
  for (const st of Object.values(state.steps)) {
    const out = st.output;
    if (out && typeof out === 'object' && !Array.isArray(out) && '__parentWaiting' in out) {
      return (out as { __parentWaiting: WaitingKind }).__parentWaiting;
    }
  }
  return findMapProgress(state);
}

function computeBackoff(retry: RetryPolicyIR, attempt: number, seed?: number): number {
  // attempt is 1-based for the attempt that just failed; delay before next
  const n = Math.max(0, attempt - 1);
  let delay: number;
  if (retry.backoff.strategy === 'fixed') {
    delay = retry.backoff.delayMs;
  } else {
    const raw = retry.backoff.initialDelayMs * Math.pow(retry.backoff.multiplier, n);
    delay = Math.min(retry.backoff.maxDelayMs, Math.floor(raw));
  }
  if (seed !== undefined) {
    // Deterministic pseudo-jitter in [0, delay*0.1] from seed+attempt — optional.
    const x = Math.abs(Math.sin(seed * 12.9898 + attempt * 78.233)) % 1;
    delay = Math.floor(delay + delay * 0.1 * x);
  }
  return delay;
}

function failRun(state: WorkflowRunState, error: WireError): AdvanceResult {
  const next: WorkflowRunState = {
    ...state,
    status: 'failed',
    error,
    active: [],
    compensationStack: [],
  };
  delete (next as { waiting?: WaitingKind }).waiting;
  return {
    state: next,
    effects: [{ type: 'fail', error }],
  };
}

function beginCompensation(
  ir: WorkflowIR,
  state: WorkflowRunState,
  error: WireError,
  now: number,
): AdvanceResult {
  if (state.compensationStack.length === 0) {
    const next: WorkflowRunState = {
      ...state,
      status: 'failed',
      error,
      active: [],
      compensationStack: [],
    };
    delete (next as { waiting?: WaitingKind }).waiting;
    return { state: next, effects: [{ type: 'fail', error }] };
  }
  const frames = [...state.compensationStack].reverse();
  const waiting: WaitingKind = {
    kind: 'compensate',
    stepId: frames[0]!.compensateStepId,
    frames,
    index: 0,
    cause: error,
  };
  const s: WorkflowRunState = {
    ...state,
    status: 'running',
    waiting,
    active: [frames[0]!.compensateStepId],
    compensationStack: [],
    error,
  };
  return enterStep(ir, s, frames[0]!.compensateStepId, now);
}

function pushCompensation(state: WorkflowRunState, step: StepIR): WorkflowRunState {
  if ((step.kind !== 'invoke' && step.kind !== 'emit') || !step.compensate) {
    return state;
  }
  const frame: CompensationFrame = {
    stepId: step.id,
    compensateStepId: step.compensate,
  };
  return {
    ...state,
    compensationStack: [...state.compensationStack, frame],
  };
}

function completeRun(state: WorkflowRunState, result?: JsonValue): AdvanceResult {
  const next: WorkflowRunState = {
    ...state,
    status: 'succeeded',
    active: [],
  };
  delete (next as { waiting?: WaitingKind }).waiting;
  if (result !== undefined) {
    (next as { result?: JsonValue }).result = result;
  }
  const effects: WorkflowEffect[] =
    result === undefined ? [{ type: 'complete' }] : [{ type: 'complete', result }];
  return { state: next, effects };
}

/**
 * Deterministic reducer: `advance(ir, state, event, now) → { state, effects }`.
 * Time is always passed in; no Date.now / Math.random (jitter only if retrySeed set).
 * Duplicate event ids are no-ops.
 */
export function advance(
  ir: WorkflowIR,
  state: WorkflowRunState,
  event: WorkflowEvent,
  now: number,
): AdvanceResult {
  if (!Number.isFinite(now) || now < 0) {
    return failRun(state, {
      code: 'INVALID_REQUEST',
      message: 'now must be a non-negative finite number',
      retryable: false,
    });
  }

  if (alreadyProcessed(state, event.id)) {
    return { state, effects: [] };
  }

  if (state.status === 'succeeded' || state.status === 'failed' || state.status === 'cancelled') {
    if (event.type === 'cancel') {
      return { state: rememberEvent(state, event.id), effects: [] };
    }
    // Ignore further progress events on terminal runs (idempotent).
    return { state: rememberEvent(state, event.id), effects: [] };
  }

  let s = rememberEvent(cloneState(state), event.id);
  s = pushHistory(s, now, event.type, event.id, 'stepId' in event ? event.stepId : undefined);

  if (event.type === 'cancel') {
    const cancelled: WorkflowRunState = {
      ...s,
      status: 'cancelled',
      active: [],
      error: {
        code: 'CANCELLED',
        message: event.reason ?? 'cancelled',
        retryable: false,
      },
    };
    delete (cancelled as { waiting?: WaitingKind }).waiting;
    const steps: Record<string, StepRunState> = { ...cancelled.steps };
    for (const id of Object.keys(steps)) {
      const st = steps[id]!;
      if (st.status === 'running' || st.status === 'waiting' || st.status === 'pending') {
        steps[id] = {
          ...st,
          status: st.status === 'pending' ? 'skipped' : 'cancelled',
        };
      }
    }
    return {
      state: { ...cancelled, steps },
      effects: [
        {
          type: 'fail',
          error: cancelled.error!,
        },
      ],
    };
  }

  if (event.type === 'start') {
    if (s.active.length > 0 || Object.values(s.steps).some((x) => x.status !== 'pending')) {
      // Already started — idempotent no-op beyond remembering the event.
      return { state: s, effects: [] };
    }
    if (event.input !== undefined && isJsonValue(event.input)) {
      s = { ...s, input: event.input };
    }
    return enterStep(ir, s, ir.entry, now);
  }

  if (event.type === 'timerFired') {
    return onTimerFired(ir, s, event.stepId, now);
  }
  if (event.type === 'eventReceived') {
    return onEventReceived(ir, s, event, now);
  }
  if (event.type === 'stepSucceeded') {
    return onStepSucceeded(ir, s, event.stepId, event.output, now);
  }
  if (event.type === 'stepFailed') {
    return onStepFailed(ir, s, event.stepId, event.error, now);
  }
  if (event.type === 'approvalResolved') {
    return onApprovalResolved(ir, s, event, now);
  }

  return failRun(s, {
    code: 'INVALID_REQUEST',
    message: `unknown event type`,
    retryable: false,
  });
}

function enterStep(
  ir: WorkflowIR,
  state: WorkflowRunState,
  stepId: string,
  now: number,
): AdvanceResult {
  const steps = stepById(ir);
  const step = steps.get(stepId);
  if (!step) {
    return failRun(state, {
      code: 'NOT_FOUND',
      message: `unknown step "${stepId}"`,
      retryable: false,
    });
  }

  const prev = state.steps[stepId] ?? emptyStepState();
  if (prev.visits >= MAX_STEP_VISITS) {
    return failRun(state, {
      code: 'RESOURCE_EXHAUSTED',
      message: `step "${stepId}" exceeded visit cap ${MAX_STEP_VISITS}`,
      retryable: false,
    });
  }

  let s = updateStep(state, stepId, {
    status: 'running',
    attempt: prev.attempt + 1,
    visits: prev.visits + 1,
    startedAt: now,
  });
  // Preserve parallel/map/compensate parent waiting; clear only when entering a top-level step.
  const preserveWaiting =
    state.waiting?.kind === 'parallel' ||
    state.waiting?.kind === 'map' ||
    state.waiting?.kind === 'compensate'
      ? state.waiting
      : undefined;
  const parallelActive =
    preserveWaiting?.kind === 'parallel'
      ? preserveWaiting.branches.filter((b) => b.status === 'pending').map((b) => b.tip)
      : undefined;
  s = {
    ...s,
    status: 'running',
    active: parallelActive ?? [stepId],
  };
  if (preserveWaiting) {
    s = { ...s, waiting: preserveWaiting };
  } else {
    delete (s as { waiting?: WaitingKind }).waiting;
  }

  return executeStep(ir, s, step, now);
}

function executeStep(
  ir: WorkflowIR,
  state: WorkflowRunState,
  step: StepIR,
  now: number,
): AdvanceResult {
  switch (step.kind) {
    case 'setVariable': {
      const ev = evalRequired(step.value, state);
      if (!ev.ok) return handleStepError(ir, state, step, ev.error, now);
      const vars = { ...state.vars, [step.variable]: ev.value };
      if (Object.keys(vars).length > MAX_VARIABLES) {
        return handleStepError(
          ir,
          state,
          step,
          {
            code: 'RESOURCE_EXHAUSTED',
            message: `exceeds ${MAX_VARIABLES} variables`,
            retryable: false,
          },
          now,
        );
      }
      let s = { ...state, vars };
      s = updateStep(s, step.id, { status: 'succeeded', output: ev.value, finishedAt: now });
      return continueFrom(ir, s, step, now);
    }
    case 'succeed': {
      let result: JsonValue | undefined;
      if (step.output) {
        const ev = evalRequired(step.output, state);
        if (!ev.ok) return handleStepError(ir, state, step, ev.error, now);
        result = ev.value;
      }
      const s = updateStep(state, step.id, {
        status: 'succeeded',
        finishedAt: now,
        ...(result !== undefined ? { output: result } : {}),
      });
      return completeRun(s, result);
    }
    case 'fail': {
      const error: WireError = {
        code: step.code ?? 'INTERNAL',
        message: step.message ?? 'workflow failed',
        retryable: false,
      };
      const s = updateStep(state, step.id, { status: 'failed', error, finishedAt: now });
      return failRun(s, error);
    }
    case 'branch': {
      for (const c of step.cases) {
        const r = evalExpr(c.condition, evalCtx(state));
        if (!r.ok) {
          return handleStepError(
            ir,
            state,
            step,
            { code: 'VALIDATION_FAILED', message: r.message, retryable: false },
            now,
          );
        }
        if (r.value === true || r.value === 1) {
          const s = updateStep(state, step.id, {
            status: 'succeeded',
            output: { goto: c.goto },
            finishedAt: now,
          });
          return enterStep(ir, s, c.goto, now);
        }
      }
      if (step.else) {
        const s = updateStep(state, step.id, {
          status: 'succeeded',
          output: { goto: step.else },
          finishedAt: now,
        });
        return enterStep(ir, s, step.else, now);
      }
      return handleStepError(
        ir,
        state,
        step,
        {
          code: 'VALIDATION_FAILED',
          message: 'branch matched no case and has no else',
          retryable: false,
        },
        now,
      );
    }
    case 'wait': {
      let at: number;
      if (step.durationMs !== undefined) {
        at = now + step.durationMs;
      } else if (step.until) {
        const ev = evalRequired(step.until, state);
        if (!ev.ok) return handleStepError(ir, state, step, ev.error, now);
        if (typeof ev.value !== 'number' || !Number.isFinite(ev.value)) {
          return handleStepError(
            ir,
            state,
            step,
            {
              code: 'VALIDATION_FAILED',
              message: 'until must evaluate to a number timestamp',
              retryable: false,
            },
            now,
          );
        }
        at = ev.value;
      } else {
        return handleStepError(
          ir,
          state,
          step,
          { code: 'VALIDATION_FAILED', message: 'wait misconfigured', retryable: false },
          now,
        );
      }
      const waiting: WaitingKind = { kind: 'timer', stepId: step.id, at };
      const s = updateStep({ ...state, status: 'waiting', waiting, active: [step.id] }, step.id, {
        status: 'waiting',
      });
      return { state: s, effects: [{ type: 'scheduleTimer', stepId: step.id, at }] };
    }
    case 'waitForEvent': {
      const corr = evalRequired(step.correlation, state);
      if (!corr.ok) return handleStepError(ir, state, step, corr.error, now);
      const timeoutAt = now + step.timeoutMs;
      const waiting: WaitingKind = {
        kind: 'event',
        stepId: step.id,
        eventContractId: step.eventContractId,
        timeoutAt,
        correlation: corr.value,
      };
      const s = updateStep({ ...state, status: 'waiting', waiting, active: [step.id] }, step.id, {
        status: 'waiting',
      });
      return {
        state: s,
        effects: [
          {
            type: 'awaitEvent',
            stepId: step.id,
            eventContractId: step.eventContractId,
            versionRange: step.versionRange,
            correlation: corr.value,
            timeoutAt,
          },
          { type: 'scheduleTimer', stepId: step.id, at: timeoutAt },
        ],
      };
    }
    case 'invoke': {
      const input = evalRequired(step.input, state);
      if (!input.ok) return handleStepError(ir, state, step, input.error, now);
      let idempotencyKey: string | undefined;
      if (step.idempotencyKey) {
        const key = evalRequired(step.idempotencyKey, state);
        if (!key.ok) return handleStepError(ir, state, step, key.error, now);
        idempotencyKey = typeof key.value === 'string' ? key.value : canonicalize(key.value);
      }
      const attempt = state.steps[step.id]?.attempt ?? 1;
      const timeoutAt = step.timeoutMs !== undefined ? now + step.timeoutMs : undefined;
      const waiting: WaitingKind = {
        kind: 'invoke',
        stepId: step.id,
        ...(timeoutAt !== undefined ? { timeoutAt } : {}),
      };
      const s = stashParentProgress(
        updateStep({ ...state, status: 'waiting', waiting, active: [step.id] }, step.id, {
          status: 'waiting',
        }),
        state.waiting,
      );
      const effect: WorkflowEffect = {
        type: 'invokeFunction',
        stepId: step.id,
        functionId: step.functionId,
        versionRange: step.versionRange,
        input: input.value,
        attempt,
      };
      if (idempotencyKey !== undefined) {
        (effect as { idempotencyKey?: string }).idempotencyKey = idempotencyKey;
      }
      const effects: WorkflowEffect[] = [effect];
      if (timeoutAt !== undefined) {
        effects.push({ type: 'scheduleTimer', stepId: step.id, at: timeoutAt });
      }
      return { state: s, effects };
    }
    case 'emit': {
      const payload = evalRequired(step.payload, state);
      if (!payload.ok) return handleStepError(ir, state, step, payload.error, now);
      let idempotencyKey: string | undefined;
      if (step.idempotencyKey) {
        const key = evalRequired(step.idempotencyKey, state);
        if (!key.ok) return handleStepError(ir, state, step, key.error, now);
        idempotencyKey = typeof key.value === 'string' ? key.value : canonicalize(key.value);
      }
      const waiting: WaitingKind = { kind: 'emit', stepId: step.id };
      const s = stashParentProgress(
        updateStep({ ...state, status: 'waiting', waiting, active: [step.id] }, step.id, {
          status: 'waiting',
        }),
        state.waiting,
      );
      const effect: WorkflowEffect = {
        type: 'emitEvent',
        stepId: step.id,
        eventContractId: step.eventContractId,
        versionRange: step.versionRange,
        payload: payload.value,
      };
      if (idempotencyKey !== undefined) {
        (effect as { idempotencyKey?: string }).idempotencyKey = idempotencyKey;
      }
      return { state: s, effects: [effect] };
    }
    case 'approve': {
      let message: JsonValue | undefined;
      if (step.message) {
        const ev = evalRequired(step.message, state);
        if (!ev.ok) return handleStepError(ir, state, step, ev.error, now);
        message = ev.value;
      }
      const timeoutAt = step.timeoutMs !== undefined ? now + step.timeoutMs : undefined;
      const waiting: WaitingKind = {
        kind: 'approval',
        stepId: step.id,
        ...(message !== undefined ? { message } : {}),
        ...(timeoutAt !== undefined ? { timeoutAt } : {}),
      };
      const s = stashParentProgress(
        updateStep({ ...state, status: 'waiting', waiting, active: [step.id] }, step.id, {
          status: 'waiting',
        }),
        state.waiting,
      );
      const effects: WorkflowEffect[] = [
        {
          type: 'requestApproval',
          stepId: step.id,
          ...(message !== undefined ? { message } : {}),
          ...(timeoutAt !== undefined ? { timeoutAt } : {}),
        },
      ];
      if (timeoutAt !== undefined) {
        effects.push({ type: 'scheduleTimer', stepId: step.id, at: timeoutAt });
      }
      return { state: s, effects };
    }
    case 'parallel': {
      // Nested parallel: stash the parent parallel/map waiting on this step, then start children.
      const parentWaiting =
        state.waiting?.kind === 'parallel' || state.waiting?.kind === 'map'
          ? state.waiting
          : undefined;
      const branches: ParallelBranchState[] = step.branches.map((root) => ({
        root,
        tip: root,
        status: 'pending' as const,
      }));
      const waiting: WaitingKind = {
        kind: 'parallel',
        stepId: step.id,
        join: step.join,
        branches,
      };
      let s: WorkflowRunState = {
        ...state,
        status: 'waiting',
        waiting,
        active: step.branches,
      };
      s = updateStep(s, step.id, {
        status: 'waiting',
        ...(parentWaiting
          ? {
              output: { __parentWaiting: parentWaiting } as unknown as JsonValue,
            }
          : {}),
      });
      return startParallelBranches(ir, s, step, now);
    }
    case 'map': {
      const itemsEv = evalRequired(step.items, state);
      if (!itemsEv.ok) return handleStepError(ir, state, step, itemsEv.error, now);
      if (!Array.isArray(itemsEv.value)) {
        return handleStepError(
          ir,
          state,
          step,
          {
            code: 'VALIDATION_FAILED',
            message: 'map.items must evaluate to an array',
            retryable: false,
          },
          now,
        );
      }
      if (itemsEv.value.length > MAX_MAP_ITEMS) {
        return handleStepError(
          ir,
          state,
          step,
          {
            code: 'RESOURCE_EXHAUSTED',
            message: `map exceeds ${MAX_MAP_ITEMS} items`,
            retryable: false,
          },
          now,
        );
      }
      if (itemsEv.value.length === 0) {
        const s = updateStep(state, step.id, {
          status: 'succeeded',
          output: [],
          finishedAt: now,
        });
        return continueFrom(ir, s, step, now);
      }
      const waiting: WaitingKind = {
        kind: 'map',
        stepId: step.id,
        items: itemsEv.value,
        index: 0,
        bodyIndex: 0,
        results: [],
      };
      let s: WorkflowRunState = {
        ...state,
        status: 'running',
        waiting,
        active: [step.id],
      };
      s = updateStep(s, step.id, { status: 'running' });
      return continueMap(ir, s, step, now);
    }
  }
}

function parallelWaitingOf(
  step: Extract<StepIR, { kind: 'parallel' }>,
  branches: readonly ParallelBranchState[],
): WaitingKind {
  return {
    kind: 'parallel',
    stepId: step.id,
    join: step.join,
    branches,
  };
}

function updateBranchTip(
  branches: readonly ParallelBranchState[],
  fromTip: string,
  toTip: string,
): ParallelBranchState[] {
  return branches.map((b) =>
    b.status === 'pending' && b.tip === fromTip ? { ...b, tip: toTip } : b,
  );
}

function markBranchStatus(
  branches: readonly ParallelBranchState[],
  tipOrRoot: string,
  status: ParallelBranchState['status'],
): ParallelBranchState[] {
  return branches.map((b) =>
    b.status === 'pending' && (b.tip === tipOrRoot || b.root === tipOrRoot) ? { ...b, status } : b,
  );
}

function startParallelBranches(
  ir: WorkflowIR,
  state: WorkflowRunState,
  step: Extract<StepIR, { kind: 'parallel' }>,
  now: number,
): AdvanceResult {
  let s = state;
  const allEffects: WorkflowEffect[] = [];
  const waiting0 = s.waiting;
  if (!waiting0 || waiting0.kind !== 'parallel') {
    return failRun(s, {
      code: 'INTERNAL',
      message: 'parallel waiting missing',
      retryable: false,
    });
  }
  let branches = [...waiting0.branches];

  for (const branch of branches) {
    if (branch.status !== 'pending') continue;
    const st = s.steps[branch.tip]?.status;
    if (st === 'succeeded' || st === 'failed' || st === 'skipped') continue;

    s = {
      ...s,
      waiting: parallelWaitingOf(step, branches),
      active: branches.filter((b) => b.status === 'pending').map((b) => b.tip),
      status: 'waiting',
    };
    const result = enterStep(ir, s, branch.tip, now);
    s = result.state;
    allEffects.push(...result.effects);

    if (s.status === 'failed' || s.status === 'cancelled') {
      return { state: s, effects: allEffects.length ? allEffects : result.effects };
    }

    // Sync branch may have completed the tip (and chain) inside enterStep.
    if (s.waiting?.kind === 'parallel' && s.waiting.stepId === step.id) {
      branches = [...s.waiting.branches];
    } else if (s.steps[step.id]?.status === 'succeeded') {
      return { state: s, effects: allEffects };
    } else if (
      s.steps[branch.tip]?.status === 'succeeded' &&
      !(
        'next' in (stepById(ir).get(branch.tip) ?? {}) &&
        (stepById(ir).get(branch.tip) as { next?: string }).next
      )
    ) {
      // Tip finished synchronously without remaining next — mark branch done via finishParallel.
      branches = markBranchStatus(branches, branch.tip, 'succeeded');
      s = { ...s, waiting: parallelWaitingOf(step, branches) };
    }

    const asyncHost = result.effects.some(
      (e) =>
        e.type === 'invokeFunction' ||
        e.type === 'scheduleTimer' ||
        e.type === 'awaitEvent' ||
        e.type === 'emitEvent' ||
        e.type === 'requestApproval',
    );
    if (asyncHost) {
      // Keep going so sibling branches also start (true parallel fan-out).
      if (s.waiting?.kind === 'parallel' && s.waiting.stepId === step.id) {
        branches = [...s.waiting.branches];
      }
      continue;
    }

    const joined = finishParallel(
      ir,
      { ...s, waiting: parallelWaitingOf(step, branches) },
      step,
      now,
    );
    s = joined.state;
    allEffects.push(...joined.effects);
    if (
      s.steps[step.id]?.status === 'succeeded' ||
      s.status === 'succeeded' ||
      s.status === 'failed'
    ) {
      return { state: s, effects: allEffects };
    }
    if (s.waiting?.kind === 'parallel' && s.waiting.stepId === step.id) {
      branches = [...s.waiting.branches];
    }
  }

  return finishParallel(
    ir,
    {
      ...s,
      waiting:
        s.waiting?.kind === 'parallel' && s.waiting.stepId === step.id
          ? s.waiting
          : parallelWaitingOf(step, branches),
    },
    step,
    now,
  );
}

function finishParallel(
  ir: WorkflowIR,
  state: WorkflowRunState,
  step: Extract<StepIR, { kind: 'parallel' }>,
  now: number,
): AdvanceResult {
  const waiting = state.waiting;
  let branches: ParallelBranchState[] =
    waiting?.kind === 'parallel' && waiting.stepId === step.id
      ? [...waiting.branches]
      : step.branches.map((root) => {
          const st = state.steps[root]?.status;
          const status: ParallelBranchState['status'] =
            st === 'succeeded'
              ? 'succeeded'
              : st === 'failed'
                ? 'failed'
                : st === 'skipped'
                  ? 'skipped'
                  : 'pending';
          return { root, tip: root, status };
        });

  // Reconcile tip statuses for sync completions that left tip succeeded.
  branches = branches.map((b) => {
    if (b.status !== 'pending') return b;
    const tipStep = stepById(ir).get(b.tip);
    const tipStatus = state.steps[b.tip]?.status;
    if (tipStatus === 'failed') return { ...b, status: 'failed' };
    if (tipStatus === 'succeeded') {
      const next = tipStep && 'next' in tipStep ? tipStep.next : undefined;
      if (!next) return { ...b, status: 'succeeded' };
    }
    return b;
  });

  const completed = branches.filter((b) => b.status === 'succeeded');
  const failed = branches.filter((b) => b.status === 'failed');
  const pending = branches.filter((b) => b.status === 'pending');

  if (step.join === 'all') {
    if (failed.length > 0) {
      const err =
        state.steps[failed[0]!.tip]?.error ??
        state.steps[failed[0]!.root]?.error ??
        ({ code: 'INTERNAL', message: 'parallel branch failed', retryable: false } as WireError);
      return handleStepError(ir, state, step, err, now);
    }
    if (pending.length > 0) {
      const w = parallelWaitingOf(step, branches);
      return {
        state: updateStep(
          {
            ...state,
            status: 'waiting',
            waiting: w,
            active: pending.map((b) => b.tip),
          },
          step.id,
          { status: 'waiting' },
        ),
        effects: [],
      };
    }
  } else {
    if (completed.length > 0) {
      let s = state;
      for (const p of pending) {
        s = updateStep(s, p.tip, { status: 'skipped', finishedAt: now });
        branches = markBranchStatus(branches, p.tip, 'skipped');
      }
      s = updateStep(s, step.id, {
        status: 'succeeded',
        output: { completed: completed.map((b) => b.root) },
        finishedAt: now,
      });
      delete (s as { waiting?: WaitingKind }).waiting;
      return continueAfterParallel(ir, s, step, now);
    }
    if (pending.length > 0) {
      const w = parallelWaitingOf(step, branches);
      return {
        state: updateStep(
          {
            ...state,
            status: 'waiting',
            waiting: w,
            active: pending.map((b) => b.tip),
          },
          step.id,
          { status: 'waiting' },
        ),
        effects: [],
      };
    }
    if (failed.length === branches.length) {
      const err =
        state.steps[failed[0]!.tip]?.error ??
        ({
          code: 'INTERNAL',
          message: 'all parallel branches failed',
          retryable: false,
        } as WireError);
      return handleStepError(ir, state, step, err, now);
    }
  }

  const s = updateStep(state, step.id, {
    status: 'succeeded',
    output: { completed: completed.map((b) => b.root) },
    finishedAt: now,
  });
  delete (s as { waiting?: WaitingKind }).waiting;
  return continueAfterParallel(ir, s, step, now);
}

function continueAfterParallel(
  ir: WorkflowIR,
  state: WorkflowRunState,
  step: Extract<StepIR, { kind: 'parallel' }>,
  now: number,
): AdvanceResult {
  // Nested parallel finished — restore parent waiting and treat this parallel step as a
  // completed tip in the parent branch (or follow its own next).
  const parent = restoreParentWaiting({
    ...state,
    steps: {
      ...state.steps,
      [step.id]: {
        ...(state.steps[step.id] ?? { status: 'succeeded', attempt: 1, visits: 1 }),
        status: 'succeeded',
        // Drop nested stash so restoreParentWaiting does not re-find this frame.
        output: { completed: true },
      },
    },
  });
  // Clear nested __parentWaiting stash explicitly.
  let s = updateStep(state, step.id, {
    status: 'succeeded',
    output: state.steps[step.id]?.output ?? { completed: true },
    finishedAt: now,
  });
  const stashed = state.steps[step.id]?.output;
  const nestedParent =
    stashed &&
    typeof stashed === 'object' &&
    !Array.isArray(stashed) &&
    '__parentWaiting' in stashed
      ? (stashed as { __parentWaiting: WaitingKind }).__parentWaiting
      : parent && parent.kind === 'parallel' && parent.stepId !== step.id
        ? parent
        : undefined;

  if (nestedParent?.kind === 'parallel') {
    let branches = [...nestedParent.branches];
    branches = updateBranchTip(branches, step.id, step.id);
    // Mark this nested parallel tip as succeeded for the parent branch.
    branches = markBranchStatus(branches, step.id, 'succeeded');
    s = {
      ...s,
      waiting: nestedParent,
      status: 'running',
    };
    // If nested parallel has next within the parent branch tip chain, follow it.
    if (step.next) {
      branches = updateBranchTip(
        nestedParent.branches.map((b) =>
          b.tip === step.id || b.root === step.id
            ? { ...b, tip: step.next!, status: 'pending' as const }
            : b,
        ),
        step.id,
        step.next,
      );
      s = {
        ...s,
        waiting: { ...nestedParent, branches },
      };
      return enterStep(ir, s, step.next, now);
    }
    const parentStep = stepById(ir).get(nestedParent.stepId) as Extract<
      StepIR,
      { kind: 'parallel' }
    >;
    return finishParallel(ir, { ...s, waiting: { ...nestedParent, branches } }, parentStep, now);
  }

  return continueFrom(ir, s, step, now);
}

function continueMap(
  ir: WorkflowIR,
  state: WorkflowRunState,
  step: Extract<StepIR, { kind: 'map' }>,
  now: number,
): AdvanceResult {
  const waiting = state.waiting;
  if (!waiting || waiting.kind !== 'map') {
    return failRun(state, {
      code: 'INTERNAL',
      message: 'map state missing',
      retryable: false,
    });
  }
  if (waiting.index >= waiting.items.length) {
    let s = updateStep(state, step.id, {
      status: 'succeeded',
      output: [...waiting.results],
      finishedAt: now,
    });
    delete (s as { waiting?: WaitingKind }).waiting;
    // clear map item vars
    const vars = { ...s.vars };
    delete vars[step.itemVar];
    if (step.indexVar) delete vars[step.indexVar];
    s = { ...s, vars };
    return continueFrom(ir, s, step, now);
  }

  const item = waiting.items[waiting.index]!;
  const vars: Record<string, JsonValue> = {
    ...state.vars,
    [step.itemVar]: item,
  };
  if (step.indexVar) vars[step.indexVar] = waiting.index;
  let s: WorkflowRunState = { ...state, vars, status: 'running' };

  if (waiting.bodyIndex >= step.body.length) {
    // finished one item
    const results = [...waiting.results, s.steps[step.body[step.body.length - 1]!]?.output ?? null];
    const nextWait: WaitingKind = {
      kind: 'map',
      stepId: step.id,
      items: waiting.items,
      index: waiting.index + 1,
      bodyIndex: 0,
      results,
    };
    s = { ...s, waiting: nextWait };
    return continueMap(ir, s, step, now);
  }

  const bodyStepId = step.body[waiting.bodyIndex]!;
  s = { ...s, waiting };
  // enterStep → executeStep → continueFrom advances map bodyIndex on sync completion.
  return enterStep(ir, s, bodyStepId, now);
}

function continueFrom(
  ir: WorkflowIR,
  state: WorkflowRunState,
  step: StepIR,
  now: number,
): AdvanceResult {
  // Compensation step finished → advance stack or fail with original cause.
  if (state.waiting?.kind === 'compensate') {
    return continueCompensation(ir, state, now);
  }

  // Parallel branch tip completed — follow next within the branch, else join.
  if (state.waiting?.kind === 'parallel') {
    const parallelStep = stepById(ir).get(state.waiting.stepId) as Extract<
      StepIR,
      { kind: 'parallel' }
    >;
    const next = 'next' in step ? step.next : undefined;
    if (next) {
      const branches = updateBranchTip(state.waiting.branches, step.id, next);
      const s: WorkflowRunState = {
        ...state,
        waiting: { ...state.waiting, branches },
        status: 'running',
      };
      return enterStep(ir, s, next, now);
    }
    const branches = markBranchStatus(state.waiting.branches, step.id, 'succeeded');
    return finishParallel(
      ir,
      { ...state, waiting: { ...state.waiting, branches } },
      parallelStep,
      now,
    );
  }

  // Map body step completed → advance body cursor.
  if (state.waiting?.kind === 'map') {
    const mapStep = stepById(ir).get(state.waiting.stepId) as Extract<StepIR, { kind: 'map' }>;
    const nextWait: WaitingKind = {
      ...state.waiting,
      bodyIndex: state.waiting.bodyIndex + 1,
    };
    return continueMap(ir, { ...state, waiting: nextWait }, mapStep, now);
  }

  const next = 'next' in step ? step.next : undefined;
  if (next) {
    return enterStep(ir, state, next, now);
  }
  if (step.kind === 'succeed' || step.kind === 'fail') {
    return { state, effects: [] };
  }
  return completeRun(state);
}

function continueCompensation(ir: WorkflowIR, state: WorkflowRunState, now: number): AdvanceResult {
  const waiting = state.waiting;
  if (!waiting || waiting.kind !== 'compensate') {
    return failRun(state, {
      code: 'INTERNAL',
      message: 'compensate state missing',
      retryable: false,
    });
  }
  const nextIndex = waiting.index + 1;
  if (nextIndex >= waiting.frames.length) {
    return failRun(state, waiting.cause);
  }
  const frame = waiting.frames[nextIndex]!;
  const nextWaiting: WaitingKind = {
    ...waiting,
    stepId: frame.compensateStepId,
    index: nextIndex,
  };
  return enterStep(
    ir,
    { ...state, waiting: nextWaiting, active: [frame.compensateStepId], status: 'running' },
    frame.compensateStepId,
    now,
  );
}

function onTimerFired(
  ir: WorkflowIR,
  state: WorkflowRunState,
  stepId: string,
  now: number,
): AdvanceResult {
  const step = stepById(ir).get(stepId);
  if (!step) {
    return failRun(state, {
      code: 'NOT_FOUND',
      message: `unknown step "${stepId}"`,
      retryable: false,
    });
  }

  const waiting = state.waiting;

  // Retry timer
  if (
    waiting?.kind === 'timer' &&
    waiting.stepId === stepId &&
    state.steps[stepId]?.status === 'waiting' &&
    step.kind !== 'wait' &&
    step.kind !== 'waitForEvent'
  ) {
    // Retry after backoff
    return enterStep(ir, state, stepId, now);
  }

  if (step.kind === 'wait') {
    if (!waiting || waiting.kind !== 'timer' || waiting.stepId !== stepId) {
      // Spurious / duplicate — ignore
      return { state, effects: [] };
    }
    if (now < waiting.at) {
      // Fired early — ignore (host should not; be tolerant)
      return { state, effects: [] };
    }
    let s = updateStep(state, stepId, {
      status: 'succeeded',
      finishedAt: now,
      output: { at: now },
    });
    delete (s as { waiting?: WaitingKind }).waiting;
    s = { ...s, status: 'running', active: [] };
    return continueFrom(ir, s, step, now);
  }

  if (step.kind === 'waitForEvent') {
    if (!waiting || waiting.kind !== 'event' || waiting.stepId !== stepId) {
      return { state, effects: [] };
    }
    if (now < waiting.timeoutAt) {
      return { state, effects: [] };
    }
    // Timeout
    return handleStepError(
      ir,
      state,
      step,
      {
        code: 'DEADLINE_EXCEEDED',
        message: `waitForEvent "${stepId}" timed out`,
        retryable: true,
      },
      now,
    );
  }

  if (step.kind === 'approve') {
    if (!waiting || waiting.kind !== 'approval' || waiting.stepId !== stepId) {
      return { state, effects: [] };
    }
    if (waiting.timeoutAt === undefined || now < waiting.timeoutAt) {
      return { state, effects: [] };
    }
    return handleStepError(
      ir,
      state,
      step,
      {
        code: 'DEADLINE_EXCEEDED',
        message: `approve "${stepId}" timed out`,
        retryable: false,
      },
      now,
    );
  }

  if (step.kind === 'invoke' && waiting?.kind === 'invoke' && waiting.timeoutAt !== undefined) {
    if (waiting.stepId === stepId && now >= waiting.timeoutAt) {
      return handleStepError(
        ir,
        state,
        step,
        {
          code: 'DEADLINE_EXCEEDED',
          message: `invoke "${stepId}" timed out`,
          retryable: true,
        },
        now,
      );
    }
  }

  return { state, effects: [] };
}

function onEventReceived(
  ir: WorkflowIR,
  state: WorkflowRunState,
  event: Extract<WorkflowEvent, { type: 'eventReceived' }>,
  now: number,
): AdvanceResult {
  const step = stepById(ir).get(event.stepId);
  const waiting = state.waiting;
  if (
    !step ||
    step.kind !== 'waitForEvent' ||
    !waiting ||
    waiting.kind !== 'event' ||
    waiting.stepId !== event.stepId
  ) {
    return { state, effects: [] };
  }
  if (event.eventContractId !== waiting.eventContractId) {
    return { state, effects: [] };
  }
  // Correlation: waiting.correlation must deep-equal a projection — we require
  // payload to contain matching correlation when correlation is an object, or equal when scalar.
  if (!correlationMatch(waiting.correlation, event.payload)) {
    return { state, effects: [] };
  }
  let s = updateStep(state, event.stepId, {
    status: 'succeeded',
    output: event.payload,
    finishedAt: now,
  });
  delete (s as { waiting?: WaitingKind }).waiting;
  s = { ...s, status: 'running', active: [] };
  return continueFrom(ir, s, step, now);
}

function correlationMatch(expected: JsonValue, payload: JsonValue): boolean {
  if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) {
    return Object.is(expected, payload) || jsonIncludes(payload, expected);
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false;
  for (const [k, v] of Object.entries(expected)) {
    if (
      !Object.is((payload as Record<string, JsonValue>)[k], v) &&
      !jsonEqual((payload as Record<string, JsonValue>)[k], v)
    ) {
      return false;
    }
  }
  return true;
}

function jsonIncludes(payload: JsonValue, expected: JsonValue): boolean {
  return jsonEqual(payload, expected);
}

function jsonEqual(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return a === b;
  try {
    return canonicalize(a) === canonicalize(b);
  } catch {
    return false;
  }
}

function onStepSucceeded(
  ir: WorkflowIR,
  state: WorkflowRunState,
  stepId: string,
  output: JsonValue | undefined,
  now: number,
): AdvanceResult {
  const step = stepById(ir).get(stepId);
  if (!step) {
    return failRun(state, {
      code: 'NOT_FOUND',
      message: `unknown step "${stepId}"`,
      retryable: false,
    });
  }

  const parentWaiting = restoreParentWaiting(state);

  let s = updateStep(state, stepId, {
    status: 'succeeded',
    finishedAt: now,
    ...(output !== undefined ? { output } : {}),
  });
  s = pushCompensation(s, step);
  delete (s as { waiting?: WaitingKind }).waiting;
  s = { ...s, status: 'running' };

  if (parentWaiting?.kind === 'compensate') {
    s = { ...s, waiting: parentWaiting };
    return continueCompensation(ir, s, now);
  }

  if (parentWaiting?.kind === 'parallel') {
    s = { ...s, waiting: parentWaiting };
    return continueFrom(ir, s, step, now);
  }

  if (parentWaiting?.kind === 'map') {
    const mapStep = stepById(ir).get(parentWaiting.stepId) as Extract<StepIR, { kind: 'map' }>;
    const nextWait: WaitingKind = {
      ...parentWaiting,
      bodyIndex: parentWaiting.bodyIndex + 1,
    };
    s = { ...s, waiting: nextWait };
    return continueMap(ir, s, mapStep, now);
  }

  return continueFrom(ir, s, step, now);
}

function onApprovalResolved(
  ir: WorkflowIR,
  state: WorkflowRunState,
  event: Extract<WorkflowEvent, { type: 'approvalResolved' }>,
  now: number,
): AdvanceResult {
  const step = stepById(ir).get(event.stepId);
  if (!step || step.kind !== 'approve') {
    return failRun(state, {
      code: 'NOT_FOUND',
      message: `unknown approve step "${event.stepId}"`,
      retryable: false,
    });
  }
  const waiting = restoreParentWaiting(state);
  if (state.waiting?.kind !== 'approval' || state.waiting.stepId !== event.stepId) {
    // Idempotent if already past this approval.
    if (state.steps[event.stepId]?.status === 'succeeded') {
      return { state, effects: [] };
    }
  }

  if (event.decision === 'approved') {
    let s = updateStep(state, event.stepId, {
      status: 'succeeded',
      output: {
        decision: 'approved',
        ...(event.actorUserId !== undefined ? { actorUserId: event.actorUserId } : {}),
        ...(event.comment !== undefined ? { comment: event.comment } : {}),
      },
      finishedAt: now,
    });
    delete (s as { waiting?: WaitingKind }).waiting;
    if (waiting?.kind === 'parallel' || waiting?.kind === 'map') {
      s = { ...s, waiting, status: 'running' };
    } else {
      s = { ...s, status: 'running' };
    }
    return continueFrom(ir, s, step, now);
  }

  const denyError: WireError = {
    code: 'PERMISSION_DENIED',
    message: event.comment ?? 'approval denied',
    retryable: false,
  };
  let s = updateStep(state, event.stepId, {
    status: 'failed',
    error: denyError,
    finishedAt: now,
  });
  delete (s as { waiting?: WaitingKind }).waiting;
  if (step.onDeny?.action === 'goto') {
    s = { ...s, status: 'running', active: [] };
    return enterStep(ir, s, step.onDeny.stepId, now);
  }
  return beginCompensation(ir, s, denyError, now);
}

function findMapProgress(
  state: WorkflowRunState,
): Extract<WaitingKind, { kind: 'map' }> | undefined {
  if (state.waiting?.kind === 'map') return state.waiting;
  for (const st of Object.values(state.steps)) {
    const out = st.output;
    if (
      out &&
      typeof out === 'object' &&
      !Array.isArray(out) &&
      '__parentWaiting' in out &&
      (out as { __parentWaiting: WaitingKind }).__parentWaiting.kind === 'map'
    ) {
      return (out as unknown as { __parentWaiting: Extract<WaitingKind, { kind: 'map' }> })
        .__parentWaiting;
    }
  }
  return undefined;
}

function onStepFailed(
  ir: WorkflowIR,
  state: WorkflowRunState,
  stepId: string,
  error: WireError,
  now: number,
): AdvanceResult {
  const step = stepById(ir).get(stepId);
  if (!step) {
    return failRun(state, {
      code: 'NOT_FOUND',
      message: `unknown step "${stepId}"`,
      retryable: false,
    });
  }
  return handleStepError(ir, state, step, error, now);
}

function handleStepError(
  ir: WorkflowIR,
  state: WorkflowRunState,
  step: StepIR,
  error: WireError,
  now: number,
): AdvanceResult {
  const attempt = state.steps[step.id]?.attempt ?? 1;
  const retry = step.retry;

  if (retry && attempt < retry.maxAttempts && retry.retryableCodes.includes(error.code)) {
    const delay = computeBackoff(retry, attempt, state.retrySeed);
    const at = now + delay;
    const waiting: WaitingKind = { kind: 'timer', stepId: step.id, at };
    const s = updateStep({ ...state, status: 'waiting', waiting, active: [step.id] }, step.id, {
      status: 'waiting',
      error,
    });
    return {
      state: s,
      effects: [{ type: 'scheduleTimer', stepId: step.id, at }],
    };
  }

  let s = updateStep(state, step.id, { status: 'failed', error, finishedAt: now });
  delete (s as { waiting?: WaitingKind }).waiting;

  if (step.onError) {
    if (step.onError.action === 'fail') {
      return failRun(s, error);
    }
    if (step.onError.action === 'goto') {
      s = { ...s, status: 'running', active: [] };
      return enterStep(ir, s, step.onError.stepId, now);
    }
    if (step.onError.action === 'continue') {
      s = updateStep(s, step.id, { status: 'succeeded', finishedAt: now });
      if (step.onError.next) {
        return enterStep(ir, { ...s, status: 'running' }, step.onError.next, now);
      }
      if ('next' in step && step.next) {
        return enterStep(ir, { ...s, status: 'running' }, step.next, now);
      }
      return completeRun(s);
    }
  }

  // Compensation step failure — still fail with original cause after stack attempt.
  if (state.waiting?.kind === 'compensate') {
    return failRun(s, state.waiting.cause);
  }

  // Parallel branch failure
  if (state.waiting?.kind === 'parallel') {
    const parallelStep = stepById(ir).get(state.waiting.stepId) as Extract<
      StepIR,
      { kind: 'parallel' }
    >;
    const branches = markBranchStatus(state.waiting.branches, step.id, 'failed');
    return finishParallel(ir, { ...s, waiting: { ...state.waiting, branches } }, parallelStep, now);
  }

  return beginCompensation(ir, s, error, now);
}

/** Snapshot helper for tests: JSON round-trip of run state. */
export function snapshotRunState(state: WorkflowRunState): WorkflowRunState {
  return JSON.parse(canonicalize(state)) as WorkflowRunState;
}
