import { isValidVersion } from '@meitheal/contracts';
import type { Expr } from './expression.js';
import { WorkflowAuthoringError } from './errors.js';
import { MAX_STEPS, MAX_TRIGGERS, STEP_ID_PATTERN, WORKFLOW_ID_PATTERN } from './limits.js';
import type { InputSchemaRefIR, OnErrorIR, RetryPolicyIR, StepKind, TriggerIR } from './types.js';

/**
 * Authoring-time step definition. The object key in `steps` is the stable step ID.
 * Display `name` is optional and mutable across versions; the key/id is not.
 */
export type StepDef = {
  readonly name?: string;
  readonly kind: StepKind;
  readonly retry?: RetryPolicyIR;
  readonly timeoutMs?: number;
  readonly onError?: OnErrorIR;
  readonly idempotencyKey?: Expr;
  readonly next?: string;
  // kind-specific (validated at canonicalize)
  readonly functionId?: string;
  readonly versionRange?: string;
  readonly input?: Expr;
  readonly eventContractId?: string;
  readonly payload?: Expr;
  readonly durationMs?: number;
  readonly until?: Expr;
  readonly correlation?: Expr;
  readonly cases?: readonly { readonly condition: Expr; readonly goto: string }[];
  readonly else?: string;
  readonly branches?: readonly string[];
  readonly join?: 'all' | 'any';
  readonly items?: Expr;
  readonly itemVar?: string;
  readonly indexVar?: string;
  readonly body?: readonly string[];
  readonly variable?: string;
  readonly value?: Expr;
  readonly code?: string;
  /** Fail step string message, or approve-step message expression. */
  readonly message?: string | Expr;
  readonly output?: Expr;
  readonly compensate?: string;
  readonly onDeny?:
    { readonly action: 'fail' } | { readonly action: 'goto'; readonly stepId: string };
};

export interface WorkflowDefinitionInput {
  readonly id: string;
  readonly version: string;
  readonly triggers: readonly TriggerIR[];
  readonly inputSchemaRef?: InputSchemaRefIR;
  readonly entry: string;
  /** Keys are stable step IDs (grammar-validated). */
  readonly steps: Readonly<Record<string, StepDef>>;
}

/**
 * Authoring-time workflow definition. Call `canonicalizeWorkflow(def)` for immutable IR.
 *
 * ## Example — customer follow-up after invoice payment
 *
 * ```ts
 * import {
 *   defineWorkflow, canonicalizeWorkflow, expr, workflowDigest,
 * } from '@meitheal/workflows';
 *
 * const followUp = defineWorkflow({
 *   id: 'crm.invoice-followup',
 *   version: '1.0.0',
 *   triggers: [{
 *     kind: 'event',
 *     eventContractId: 'invoicing.invoice-paid',
 *     versionRange: '^1.0.0',
 *   }],
 *   entry: 'notify_owner',
 *   steps: {
 *     notify_owner: {
 *       name: 'Notify account owner',
 *       kind: 'invoke',
 *       functionId: 'crm.notify-owner',
 *       versionRange: '^1.0.0',
 *       input: expr.object({
 *         customerId: expr.ref('input.customerId'),
 *         invoiceId: expr.ref('input.invoiceId'),
 *       }),
 *       next: 'wait_two_days',
 *     },
 *     wait_two_days: {
 *       name: 'Wait two days',
 *       kind: 'wait',
 *       durationMs: 2 * 24 * 60 * 60 * 1000,
 *       next: 'check_engagement',
 *     },
 *     check_engagement: {
 *       name: 'Branch on engagement',
 *       kind: 'branch',
 *       cases: [{
 *         condition: expr.eq(expr.ref('input.engaged'), expr.lit(true)),
 *         goto: 'done',
 *       }],
 *       else: 'send_reminder',
 *     },
 *     send_reminder: {
 *       name: 'Emit reminder event',
 *       kind: 'emit',
 *       eventContractId: 'crm.followup-reminder',
 *       versionRange: '^1.0.0',
 *       payload: expr.object({
 *         customerId: expr.ref('input.customerId'),
 *       }),
 *       next: 'done',
 *     },
 *     done: {
 *       name: 'Complete',
 *       kind: 'succeed',
 *       output: expr.object({ status: expr.lit('ok') }),
 *     },
 *   },
 * });
 *
 * const ir = canonicalizeWorkflow(followUp);
 * const digest = await workflowDigest(ir);
 * ```
 */
export interface WorkflowDefinition {
  readonly id: string;
  readonly version: string;
  readonly triggers: readonly TriggerIR[];
  readonly inputSchemaRef?: InputSchemaRefIR;
  readonly entry: string;
  readonly steps: Readonly<Record<string, StepDef>>;
  readonly __brand: 'WorkflowDefinition';
}

export function defineWorkflow(input: WorkflowDefinitionInput): WorkflowDefinition {
  if (input === null || typeof input !== 'object') {
    throw new WorkflowAuthoringError('defineWorkflow input must be an object', 'workflow');
  }

  if (
    typeof input.id !== 'string' ||
    !WORKFLOW_ID_PATTERN.test(input.id) ||
    input.id.length > 256
  ) {
    throw new WorkflowAuthoringError(
      `workflow id must be a lowercase dotted slug (got "${String(input.id)}")`,
      'workflow.id',
    );
  }

  if (typeof input.version !== 'string' || !isValidVersion(input.version)) {
    throw new WorkflowAuthoringError(
      `workflow version must be a valid npm semver (got "${String(input.version)}")`,
      'workflow.version',
    );
  }

  if (!Array.isArray(input.triggers) || input.triggers.length === 0) {
    throw new WorkflowAuthoringError(
      'workflow must declare at least one trigger',
      'workflow.triggers',
    );
  }
  if (input.triggers.length > MAX_TRIGGERS) {
    throw new WorkflowAuthoringError(
      `workflow exceeds ${MAX_TRIGGERS} triggers`,
      'workflow.triggers',
    );
  }

  if (typeof input.entry !== 'string' || !STEP_ID_PATTERN.test(input.entry)) {
    throw new WorkflowAuthoringError(
      `entry must be a valid step id (got "${String(input.entry)}")`,
      'workflow.entry',
    );
  }

  if (!input.steps || typeof input.steps !== 'object' || Array.isArray(input.steps)) {
    throw new WorkflowAuthoringError('workflow steps must be an object', 'workflow.steps');
  }

  const keys = Object.keys(input.steps);
  if (keys.length === 0) {
    throw new WorkflowAuthoringError('workflow must declare at least one step', 'workflow.steps');
  }
  if (keys.length > MAX_STEPS) {
    throw new WorkflowAuthoringError(`workflow exceeds ${MAX_STEPS} steps`, 'workflow.steps');
  }

  for (const key of keys) {
    if (!STEP_ID_PATTERN.test(key)) {
      throw new WorkflowAuthoringError(
        `step id "${key}" must match ${STEP_ID_PATTERN}`,
        `workflow.steps.${key}`,
      );
    }
    const step = input.steps[key];
    if (!step || typeof step !== 'object' || typeof step.kind !== 'string') {
      throw new WorkflowAuthoringError(
        `step "${key}" must declare a kind`,
        `workflow.steps.${key}`,
      );
    }
  }

  if (!(input.entry in input.steps)) {
    throw new WorkflowAuthoringError(
      `entry step "${input.entry}" is not declared`,
      'workflow.entry',
    );
  }

  const def: WorkflowDefinition = {
    id: input.id,
    version: input.version,
    triggers: input.triggers,
    entry: input.entry,
    steps: input.steps,
    __brand: 'WorkflowDefinition',
  };
  if (input.inputSchemaRef !== undefined) {
    (def as { inputSchemaRef?: InputSchemaRefIR }).inputSchemaRef = input.inputSchemaRef;
  }
  return def;
}
