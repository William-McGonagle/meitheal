import {
  ERROR_CODES,
  EventContractId,
  FunctionId,
  isValidRange,
  isValidVersion,
} from '@meitheal/contracts';
import { z } from 'zod';
import { exprSchema } from './expression.js';
import {
  MAX_BACKOFF_MS,
  MAX_BRANCH_CASES,
  MAX_INITIAL_BACKOFF_MS,
  MAX_MAP_ITEMS,
  MAX_NAME_LENGTH,
  MAX_PARALLEL_FANOUT,
  MAX_RETRY_ATTEMPTS,
  MAX_STEPS,
  MAX_TIMEOUT_MS,
  MAX_TRIGGERS,
  MAX_WAIT_MS,
  STEP_ID_PATTERN,
  VAR_NAME_PATTERN,
  WORKFLOW_ID_PATTERN,
} from './limits.js';
import type { WorkflowIR } from './types.js';

const stepIdSchema = z.string().regex(STEP_ID_PATTERN);
const varNameSchema = z.string().regex(VAR_NAME_PATTERN);
const workflowIdSchema = z.string().max(256).regex(WORKFLOW_ID_PATTERN);
const versionSchema = z.string().max(256).refine(isValidVersion, 'must be a semantic version');
const versionRangeSchema = z
  .string()
  .max(256)
  .refine(isValidRange, 'must be a valid version range');

const errorCodeSchema = z.enum(ERROR_CODES);

const retryBackoffSchema = z.discriminatedUnion('strategy', [
  z
    .object({
      strategy: z.literal('fixed'),
      delayMs: z.number().int().min(0).max(MAX_BACKOFF_MS),
    })
    .strict(),
  z
    .object({
      strategy: z.literal('exponential'),
      initialDelayMs: z.number().int().min(0).max(MAX_INITIAL_BACKOFF_MS),
      maxDelayMs: z.number().int().min(0).max(MAX_BACKOFF_MS),
      multiplier: z.number().min(1).max(16),
    })
    .strict(),
]);

const retryPolicySchema = z
  .object({
    maxAttempts: z.number().int().min(1).max(MAX_RETRY_ATTEMPTS),
    backoff: retryBackoffSchema,
    retryableCodes: z.array(errorCodeSchema).min(1).max(ERROR_CODES.length),
  })
  .strict();

const onErrorSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('goto'), stepId: stepIdSchema }).strict(),
  z.object({ action: z.literal('fail') }).strict(),
  z
    .object({
      action: z.literal('continue'),
      next: stepIdSchema.optional(),
    })
    .strict(),
]);

const stepCommonFields = {
  id: stepIdSchema,
  name: z.string().min(1).max(MAX_NAME_LENGTH).optional(),
  retry: retryPolicySchema.optional(),
  timeoutMs: z.number().int().min(1).max(MAX_TIMEOUT_MS).optional(),
  onError: onErrorSchema.optional(),
  idempotencyKey: exprSchema.optional(),
};

const invokeStepSchema = z
  .object({
    ...stepCommonFields,
    kind: z.literal('invoke'),
    functionId: FunctionId,
    versionRange: versionRangeSchema,
    input: exprSchema,
    next: stepIdSchema.optional(),
    compensate: stepIdSchema.optional(),
  })
  .strict();

const emitStepSchema = z
  .object({
    ...stepCommonFields,
    kind: z.literal('emit'),
    eventContractId: EventContractId,
    versionRange: versionRangeSchema,
    payload: exprSchema,
    next: stepIdSchema.optional(),
    compensate: stepIdSchema.optional(),
  })
  .strict();

const approveOnDenySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('fail') }).strict(),
  z.object({ action: z.literal('goto'), stepId: stepIdSchema }).strict(),
]);

const approveStepSchema = z
  .object({
    ...stepCommonFields,
    kind: z.literal('approve'),
    message: exprSchema.optional(),
    timeoutMs: z.number().int().min(1).max(MAX_TIMEOUT_MS).optional(),
    next: stepIdSchema.optional(),
    onDeny: approveOnDenySchema.optional(),
  })
  .strict();

const waitStepSchema = z
  .object({
    ...stepCommonFields,
    kind: z.literal('wait'),
    durationMs: z.number().int().min(0).max(MAX_WAIT_MS).optional(),
    until: exprSchema.optional(),
    next: stepIdSchema.optional(),
  })
  .strict();

const waitForEventStepSchema = z
  .object({
    ...stepCommonFields,
    kind: z.literal('waitForEvent'),
    eventContractId: EventContractId,
    versionRange: versionRangeSchema,
    correlation: exprSchema,
    timeoutMs: z.number().int().min(1).max(MAX_WAIT_MS),
    next: stepIdSchema.optional(),
  })
  .strict();

const branchStepSchema = z
  .object({
    ...stepCommonFields,
    kind: z.literal('branch'),
    cases: z
      .array(
        z
          .object({
            condition: exprSchema,
            goto: stepIdSchema,
          })
          .strict(),
      )
      .min(1)
      .max(MAX_BRANCH_CASES),
    else: stepIdSchema.optional(),
  })
  .strict();

const parallelStepSchema = z
  .object({
    ...stepCommonFields,
    kind: z.literal('parallel'),
    branches: z.array(stepIdSchema).min(1).max(MAX_PARALLEL_FANOUT),
    join: z.enum(['all', 'any']),
    next: stepIdSchema.optional(),
  })
  .strict();

const mapStepSchema = z
  .object({
    ...stepCommonFields,
    kind: z.literal('map'),
    items: exprSchema,
    itemVar: varNameSchema,
    indexVar: varNameSchema.optional(),
    body: z.array(stepIdSchema).min(1).max(MAX_MAP_ITEMS),
    next: stepIdSchema.optional(),
  })
  .strict();

const setVariableStepSchema = z
  .object({
    ...stepCommonFields,
    kind: z.literal('setVariable'),
    variable: varNameSchema,
    value: exprSchema,
    next: stepIdSchema.optional(),
  })
  .strict();

const failStepSchema = z
  .object({
    ...stepCommonFields,
    kind: z.literal('fail'),
    code: errorCodeSchema.optional(),
    message: z.string().min(1).max(2000).optional(),
  })
  .strict();

const succeedStepSchema = z
  .object({
    ...stepCommonFields,
    kind: z.literal('succeed'),
    output: exprSchema.optional(),
  })
  .strict();

export const stepIrSchema = z.discriminatedUnion('kind', [
  invokeStepSchema,
  emitStepSchema,
  waitStepSchema,
  waitForEventStepSchema,
  approveStepSchema,
  branchStepSchema,
  parallelStepSchema,
  mapStepSchema,
  setVariableStepSchema,
  failStepSchema,
  succeedStepSchema,
]);

const triggerSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('event'),
      eventContractId: EventContractId,
      versionRange: versionRangeSchema,
    })
    .strict(),
  z.object({ kind: z.literal('manual') }).strict(),
  z
    .object({
      kind: z.literal('schedule'),
      cron: z.string().min(1).max(256),
      timezone: z.string().min(1).max(64).optional(),
    })
    .strict(),
]);

const inputSchemaRefSchema = z
  .object({
    id: z.string().min(1).max(256).regex(WORKFLOW_ID_PATTERN),
    versionRange: versionRangeSchema.optional(),
  })
  .strict();

export const workflowIrSchema = z
  .object({
    id: workflowIdSchema,
    version: versionSchema,
    triggers: z.array(triggerSchema).min(1).max(MAX_TRIGGERS),
    inputSchemaRef: inputSchemaRefSchema.optional(),
    entry: stepIdSchema,
    steps: z.array(stepIrSchema).min(1).max(MAX_STEPS),
  })
  .strict() as z.ZodType<WorkflowIR>;
