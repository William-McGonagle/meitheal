import {
  ERROR_CODES,
  EventContractId,
  FunctionId,
  isValidRange,
  type ErrorCode,
} from '@meitheal/contracts';
import type { WorkflowDefinition, StepDef } from './define.js';
import { WorkflowAuthoringError } from './errors.js';
import type { Expr } from './expression.js';
import { freezeDeep } from './freeze.js';
import {
  MAX_BACKOFF_MS,
  MAX_BRANCH_CASES,
  MAX_INITIAL_BACKOFF_MS,
  MAX_MAP_ITEMS,
  MAX_NAME_LENGTH,
  MAX_PARALLEL_FANOUT,
  MAX_RETRY_ATTEMPTS,
  MAX_TIMEOUT_MS,
  MAX_WAIT_MS,
  STEP_ID_PATTERN,
  VAR_NAME_PATTERN,
} from './limits.js';
import type { OnErrorIR, RetryPolicyIR, StepIR, TriggerIR, WorkflowIR } from './types.js';

const ERROR_CODE_SET = new Set<string>(ERROR_CODES);

function byId(a: { id: string }, b: { id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function requireExpr(value: Expr | undefined, path: string): Expr {
  if (value === undefined || value === null || typeof value !== 'object' || !('op' in value)) {
    throw new WorkflowAuthoringError('expected an expression AST node', path);
  }
  return value;
}

function optionalExpr(value: Expr | undefined): Expr | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || !('op' in value)) {
    throw new WorkflowAuthoringError('expected an expression AST node', 'expr');
  }
  return value;
}

function canonicalizeRetry(
  retry: RetryPolicyIR | undefined,
  path: string,
): RetryPolicyIR | undefined {
  if (retry === undefined) return undefined;
  if (
    typeof retry.maxAttempts !== 'number' ||
    !Number.isInteger(retry.maxAttempts) ||
    retry.maxAttempts < 1 ||
    retry.maxAttempts > MAX_RETRY_ATTEMPTS
  ) {
    throw new WorkflowAuthoringError(
      `retry.maxAttempts must be 1..${MAX_RETRY_ATTEMPTS}`,
      `${path}.maxAttempts`,
    );
  }
  if (!retry.backoff || typeof retry.backoff !== 'object') {
    throw new WorkflowAuthoringError('retry.backoff is required', `${path}.backoff`);
  }
  let backoff: RetryPolicyIR['backoff'];
  if (retry.backoff.strategy === 'fixed') {
    if (
      typeof retry.backoff.delayMs !== 'number' ||
      !Number.isInteger(retry.backoff.delayMs) ||
      retry.backoff.delayMs < 0 ||
      retry.backoff.delayMs > MAX_BACKOFF_MS
    ) {
      throw new WorkflowAuthoringError(
        `fixed delayMs must be 0..${MAX_BACKOFF_MS}`,
        `${path}.backoff.delayMs`,
      );
    }
    backoff = { strategy: 'fixed', delayMs: retry.backoff.delayMs };
  } else if (retry.backoff.strategy === 'exponential') {
    const { initialDelayMs, maxDelayMs, multiplier } = retry.backoff;
    if (
      typeof initialDelayMs !== 'number' ||
      !Number.isInteger(initialDelayMs) ||
      initialDelayMs < 0 ||
      initialDelayMs > MAX_INITIAL_BACKOFF_MS
    ) {
      throw new WorkflowAuthoringError(
        `initialDelayMs must be 0..${MAX_INITIAL_BACKOFF_MS}`,
        `${path}.backoff.initialDelayMs`,
      );
    }
    if (
      typeof maxDelayMs !== 'number' ||
      !Number.isInteger(maxDelayMs) ||
      maxDelayMs < 0 ||
      maxDelayMs > MAX_BACKOFF_MS
    ) {
      throw new WorkflowAuthoringError(
        `maxDelayMs must be 0..${MAX_BACKOFF_MS}`,
        `${path}.backoff.maxDelayMs`,
      );
    }
    if (typeof multiplier !== 'number' || multiplier < 1 || multiplier > 16) {
      throw new WorkflowAuthoringError('multiplier must be 1..16', `${path}.backoff.multiplier`);
    }
    backoff = { strategy: 'exponential', initialDelayMs, maxDelayMs, multiplier };
  } else {
    throw new WorkflowAuthoringError(
      'backoff.strategy must be fixed|exponential',
      `${path}.backoff`,
    );
  }
  if (!Array.isArray(retry.retryableCodes) || retry.retryableCodes.length === 0) {
    throw new WorkflowAuthoringError('retryableCodes required', `${path}.retryableCodes`);
  }
  for (const code of retry.retryableCodes) {
    if (!ERROR_CODE_SET.has(code)) {
      throw new WorkflowAuthoringError(`unknown error code "${code}"`, `${path}.retryableCodes`);
    }
  }
  return {
    maxAttempts: retry.maxAttempts,
    backoff,
    retryableCodes: [...retry.retryableCodes] as ErrorCode[],
  };
}

function canonicalizeOnError(onError: OnErrorIR | undefined, path: string): OnErrorIR | undefined {
  if (onError === undefined) return undefined;
  if (onError.action === 'fail') return { action: 'fail' };
  if (onError.action === 'goto') {
    if (typeof onError.stepId !== 'string' || !STEP_ID_PATTERN.test(onError.stepId)) {
      throw new WorkflowAuthoringError('onError.goto needs a valid step id', path);
    }
    return { action: 'goto', stepId: onError.stepId };
  }
  if (onError.action === 'continue') {
    if (onError.next !== undefined && !STEP_ID_PATTERN.test(onError.next)) {
      throw new WorkflowAuthoringError('onError.continue.next invalid', path);
    }
    const out: OnErrorIR = { action: 'continue' };
    if (onError.next !== undefined) {
      return { action: 'continue', next: onError.next };
    }
    return out;
  }
  throw new WorkflowAuthoringError('onError.action must be goto|fail|continue', path);
}

function commonFields(id: string, def: StepDef, path: string) {
  const base: {
    id: string;
    name?: string;
    retry?: RetryPolicyIR;
    timeoutMs?: number;
    onError?: OnErrorIR;
    idempotencyKey?: Expr;
  } = { id };

  if (def.name !== undefined) {
    if (
      typeof def.name !== 'string' ||
      def.name.length === 0 ||
      def.name.length > MAX_NAME_LENGTH
    ) {
      throw new WorkflowAuthoringError(`name must be 1..${MAX_NAME_LENGTH} chars`, `${path}.name`);
    }
    base.name = def.name;
  }
  const retry = canonicalizeRetry(def.retry, `${path}.retry`);
  if (retry) base.retry = retry;
  if (def.timeoutMs !== undefined) {
    if (
      typeof def.timeoutMs !== 'number' ||
      !Number.isInteger(def.timeoutMs) ||
      def.timeoutMs < 1 ||
      def.timeoutMs > MAX_TIMEOUT_MS
    ) {
      throw new WorkflowAuthoringError(
        `timeoutMs must be 1..${MAX_TIMEOUT_MS}`,
        `${path}.timeoutMs`,
      );
    }
    base.timeoutMs = def.timeoutMs;
  }
  const onError = canonicalizeOnError(def.onError, `${path}.onError`);
  if (onError) base.onError = onError;
  const idem = optionalExpr(def.idempotencyKey);
  if (idem) base.idempotencyKey = idem;
  return base;
}

function withNext<T extends object>(step: T, next: string | undefined): T {
  if (next === undefined) return step;
  if (!STEP_ID_PATTERN.test(next)) {
    throw new WorkflowAuthoringError(`invalid next step id "${next}"`, 'next');
  }
  return { ...step, next } as T;
}

function buildStep(id: string, def: StepDef): StepIR {
  const path = `steps.${id}`;
  const common = commonFields(id, def, path);

  switch (def.kind) {
    case 'invoke': {
      const fid = FunctionId.safeParse(def.functionId);
      if (!fid.success) {
        throw new WorkflowAuthoringError('invalid functionId', `${path}.functionId`);
      }
      if (typeof def.versionRange !== 'string' || !isValidRange(def.versionRange)) {
        throw new WorkflowAuthoringError('invalid versionRange', `${path}.versionRange`);
      }
      let invokeStep: StepIR = {
        ...common,
        kind: 'invoke' as const,
        functionId: fid.data,
        versionRange: def.versionRange,
        input: requireExpr(def.input, `${path}.input`),
      };
      if (def.compensate !== undefined) {
        if (!STEP_ID_PATTERN.test(def.compensate)) {
          throw new WorkflowAuthoringError(
            `invalid compensate step id "${def.compensate}"`,
            `${path}.compensate`,
          );
        }
        invokeStep = { ...invokeStep, compensate: def.compensate };
      }
      return withNext(invokeStep, def.next);
    }
    case 'emit': {
      const eid = EventContractId.safeParse(def.eventContractId);
      if (!eid.success) {
        throw new WorkflowAuthoringError('invalid eventContractId', `${path}.eventContractId`);
      }
      if (typeof def.versionRange !== 'string' || !isValidRange(def.versionRange)) {
        throw new WorkflowAuthoringError('invalid versionRange', `${path}.versionRange`);
      }
      let emitStep: StepIR = {
        ...common,
        kind: 'emit' as const,
        eventContractId: eid.data,
        versionRange: def.versionRange,
        payload: requireExpr(def.payload, `${path}.payload`),
      };
      if (def.compensate !== undefined) {
        if (!STEP_ID_PATTERN.test(def.compensate)) {
          throw new WorkflowAuthoringError(
            `invalid compensate step id "${def.compensate}"`,
            `${path}.compensate`,
          );
        }
        emitStep = { ...emitStep, compensate: def.compensate };
      }
      return withNext(emitStep, def.next);
    }
    case 'approve': {
      let approveStep: StepIR = { ...common, kind: 'approve' as const };
      if (def.message !== undefined) {
        if (typeof def.message === 'string') {
          throw new WorkflowAuthoringError(
            'approve.message must be an expression AST (use expr.lit / expr.object)',
            `${path}.message`,
          );
        }
        approveStep = {
          ...approveStep,
          message: requireExpr(def.message, `${path}.message`),
        };
      }
      if (def.timeoutMs !== undefined) {
        if (
          typeof def.timeoutMs !== 'number' ||
          !Number.isInteger(def.timeoutMs) ||
          def.timeoutMs < 1 ||
          def.timeoutMs > MAX_TIMEOUT_MS
        ) {
          throw new WorkflowAuthoringError(
            `timeoutMs must be 1..${MAX_TIMEOUT_MS}`,
            `${path}.timeoutMs`,
          );
        }
        approveStep = { ...approveStep, timeoutMs: def.timeoutMs };
      }
      if (def.onDeny !== undefined) {
        if (def.onDeny.action === 'fail') {
          approveStep = { ...approveStep, onDeny: { action: 'fail' } };
        } else if (
          def.onDeny.action === 'goto' &&
          typeof def.onDeny.stepId === 'string' &&
          STEP_ID_PATTERN.test(def.onDeny.stepId)
        ) {
          approveStep = {
            ...approveStep,
            onDeny: { action: 'goto', stepId: def.onDeny.stepId },
          };
        } else {
          throw new WorkflowAuthoringError('invalid onDeny', `${path}.onDeny`);
        }
      }
      return withNext(approveStep, def.next);
    }
    case 'wait': {
      if (def.durationMs === undefined && def.until === undefined) {
        throw new WorkflowAuthoringError('wait requires durationMs or until', path);
      }
      if (def.durationMs !== undefined && def.until !== undefined) {
        throw new WorkflowAuthoringError('wait cannot have both durationMs and until', path);
      }
      const step: StepIR = {
        ...common,
        kind: 'wait',
      };
      let built: StepIR = step;
      if (def.durationMs !== undefined) {
        if (
          typeof def.durationMs !== 'number' ||
          !Number.isInteger(def.durationMs) ||
          def.durationMs < 0 ||
          def.durationMs > MAX_WAIT_MS
        ) {
          throw new WorkflowAuthoringError(
            `durationMs must be 0..${MAX_WAIT_MS}`,
            `${path}.durationMs`,
          );
        }
        built = { ...built, durationMs: def.durationMs };
      }
      if (def.until !== undefined) {
        built = { ...built, until: requireExpr(def.until, `${path}.until`) };
      }
      return withNext(built, def.next);
    }
    case 'waitForEvent': {
      const eid = EventContractId.safeParse(def.eventContractId);
      if (!eid.success) {
        throw new WorkflowAuthoringError('invalid eventContractId', `${path}.eventContractId`);
      }
      if (typeof def.versionRange !== 'string' || !isValidRange(def.versionRange)) {
        throw new WorkflowAuthoringError('invalid versionRange', `${path}.versionRange`);
      }
      if (
        typeof def.timeoutMs !== 'number' ||
        !Number.isInteger(def.timeoutMs) ||
        def.timeoutMs < 1 ||
        def.timeoutMs > MAX_WAIT_MS
      ) {
        throw new WorkflowAuthoringError(
          `timeoutMs must be 1..${MAX_WAIT_MS}`,
          `${path}.timeoutMs`,
        );
      }
      return withNext(
        {
          ...common,
          kind: 'waitForEvent' as const,
          eventContractId: eid.data,
          versionRange: def.versionRange,
          correlation: requireExpr(def.correlation, `${path}.correlation`),
          timeoutMs: def.timeoutMs,
        },
        def.next,
      );
    }
    case 'branch': {
      if (!Array.isArray(def.cases) || def.cases.length === 0) {
        throw new WorkflowAuthoringError('branch requires cases', `${path}.cases`);
      }
      if (def.cases.length > MAX_BRANCH_CASES) {
        throw new WorkflowAuthoringError(
          `branch exceeds ${MAX_BRANCH_CASES} cases`,
          `${path}.cases`,
        );
      }
      const cases = def.cases.map((c, i) => {
        if (typeof c.goto !== 'string' || !STEP_ID_PATTERN.test(c.goto)) {
          throw new WorkflowAuthoringError('invalid case goto', `${path}.cases[${i}].goto`);
        }
        return {
          condition: requireExpr(c.condition, `${path}.cases[${i}].condition`),
          goto: c.goto,
        };
      });
      const step: StepIR = { ...common, kind: 'branch', cases };
      if (def.else !== undefined) {
        if (!STEP_ID_PATTERN.test(def.else)) {
          throw new WorkflowAuthoringError('invalid else step id', `${path}.else`);
        }
        return { ...step, else: def.else };
      }
      return step;
    }
    case 'parallel': {
      if (!Array.isArray(def.branches) || def.branches.length === 0) {
        throw new WorkflowAuthoringError('parallel requires branches', `${path}.branches`);
      }
      if (def.branches.length > MAX_PARALLEL_FANOUT) {
        throw new WorkflowAuthoringError(
          `parallel exceeds ${MAX_PARALLEL_FANOUT} branches`,
          `${path}.branches`,
        );
      }
      for (const b of def.branches) {
        if (!STEP_ID_PATTERN.test(b)) {
          throw new WorkflowAuthoringError(`invalid branch step id "${b}"`, `${path}.branches`);
        }
      }
      if (def.join !== 'all' && def.join !== 'any') {
        throw new WorkflowAuthoringError('join must be all|any', `${path}.join`);
      }
      return withNext(
        {
          ...common,
          kind: 'parallel' as const,
          branches: [...def.branches],
          join: def.join,
        },
        def.next,
      );
    }
    case 'map': {
      if (typeof def.itemVar !== 'string' || !VAR_NAME_PATTERN.test(def.itemVar)) {
        throw new WorkflowAuthoringError('invalid itemVar', `${path}.itemVar`);
      }
      if (!Array.isArray(def.body) || def.body.length === 0) {
        throw new WorkflowAuthoringError('map requires body steps', `${path}.body`);
      }
      if (def.body.length > MAX_MAP_ITEMS) {
        throw new WorkflowAuthoringError(`map body exceeds ${MAX_MAP_ITEMS}`, `${path}.body`);
      }
      for (const b of def.body) {
        if (!STEP_ID_PATTERN.test(b)) {
          throw new WorkflowAuthoringError(`invalid body step id "${b}"`, `${path}.body`);
        }
      }
      let step: StepIR = {
        ...common,
        kind: 'map',
        items: requireExpr(def.items, `${path}.items`),
        itemVar: def.itemVar,
        body: [...def.body],
      };
      if (def.indexVar !== undefined) {
        if (!VAR_NAME_PATTERN.test(def.indexVar)) {
          throw new WorkflowAuthoringError('invalid indexVar', `${path}.indexVar`);
        }
        step = { ...step, indexVar: def.indexVar };
      }
      return withNext(step, def.next);
    }
    case 'setVariable': {
      if (typeof def.variable !== 'string' || !VAR_NAME_PATTERN.test(def.variable)) {
        throw new WorkflowAuthoringError('invalid variable name', `${path}.variable`);
      }
      return withNext(
        {
          ...common,
          kind: 'setVariable' as const,
          variable: def.variable,
          value: requireExpr(def.value, `${path}.value`),
        },
        def.next,
      );
    }
    case 'fail': {
      let step: StepIR = { ...common, kind: 'fail' };
      if (def.code !== undefined) {
        if (!ERROR_CODE_SET.has(def.code)) {
          throw new WorkflowAuthoringError(`unknown error code "${def.code}"`, `${path}.code`);
        }
        step = { ...step, code: def.code as ErrorCode };
      }
      if (def.message !== undefined) {
        if (
          typeof def.message !== 'string' ||
          def.message.length === 0 ||
          def.message.length > 2000
        ) {
          throw new WorkflowAuthoringError('invalid fail message', `${path}.message`);
        }
        step = { ...step, message: def.message };
      }
      return step;
    }
    case 'succeed': {
      let step: StepIR = { ...common, kind: 'succeed' };
      if (def.output !== undefined) {
        step = { ...step, output: requireExpr(def.output, `${path}.output`) };
      }
      return step;
    }
    default:
      throw new WorkflowAuthoringError(
        `unsupported step kind "${String((def as StepDef).kind)}"`,
        path,
      );
  }
}

function canonicalizeTriggers(triggers: readonly TriggerIR[]): TriggerIR[] {
  return triggers.map((t, i) => {
    const path = `triggers[${i}]`;
    if (t.kind === 'manual') return { kind: 'manual' };
    if (t.kind === 'event') {
      const eid = EventContractId.safeParse(t.eventContractId);
      if (!eid.success) {
        throw new WorkflowAuthoringError('invalid eventContractId', `${path}.eventContractId`);
      }
      if (typeof t.versionRange !== 'string' || !isValidRange(t.versionRange)) {
        throw new WorkflowAuthoringError('invalid versionRange', `${path}.versionRange`);
      }
      return {
        kind: 'event' as const,
        eventContractId: eid.data,
        versionRange: t.versionRange,
      };
    }
    if (t.kind === 'schedule') {
      if (typeof t.cron !== 'string' || t.cron.length === 0 || t.cron.length > 256) {
        throw new WorkflowAuthoringError('invalid cron', `${path}.cron`);
      }
      const out: TriggerIR = { kind: 'schedule', cron: t.cron };
      if (t.timezone !== undefined) {
        if (typeof t.timezone !== 'string' || t.timezone.length === 0 || t.timezone.length > 64) {
          throw new WorkflowAuthoringError('invalid timezone', `${path}.timezone`);
        }
        return { kind: 'schedule', cron: t.cron, timezone: t.timezone };
      }
      return out;
    }
    throw new WorkflowAuthoringError('unsupported trigger kind', path);
  });
}

/**
 * Produce canonical, deep-frozen WorkflowIR from an authoring definition.
 * Steps are sorted by stable id. Throws WorkflowAuthoringError on structural errors.
 */
export function canonicalizeWorkflow(def: WorkflowDefinition): WorkflowIR {
  if (!def || def.__brand !== 'WorkflowDefinition') {
    throw new WorkflowAuthoringError(
      'expected a WorkflowDefinition from defineWorkflow',
      'workflow',
    );
  }

  const steps: StepIR[] = [];
  for (const id of Object.keys(def.steps)) {
    steps.push(buildStep(id, def.steps[id]!));
  }
  steps.sort(byId);

  const ir: WorkflowIR = {
    id: def.id,
    version: def.version,
    triggers: canonicalizeTriggers(def.triggers),
    entry: def.entry,
    steps,
  };

  if (def.inputSchemaRef !== undefined) {
    const ref = def.inputSchemaRef;
    if (typeof ref.id !== 'string' || ref.id.length === 0) {
      throw new WorkflowAuthoringError('inputSchemaRef.id required', 'inputSchemaRef.id');
    }
    const built: WorkflowIR['inputSchemaRef'] = { id: ref.id };
    if (ref.versionRange !== undefined) {
      if (!isValidRange(ref.versionRange)) {
        throw new WorkflowAuthoringError('invalid versionRange', 'inputSchemaRef.versionRange');
      }
      (built as { versionRange?: string }).versionRange = ref.versionRange;
    }
    (ir as { inputSchemaRef?: typeof built }).inputSchemaRef = built;
  }

  return freezeDeep(ir);
}
