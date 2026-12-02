/**
 * `@meitheal/workflows` — portable workflow graph IR, validation, and pure interpreter.
 *
 * ## Authoring
 *
 * Every step has a **stable step ID** (object key / `id`) separate from its optional display
 * `name`, so in-flight runs can survive workflow upgrades keyed by step ID.
 *
 * ```ts
 * import {
 *   defineWorkflow,
 *   canonicalizeWorkflow,
 *   expr,
 *   workflowDigest,
 *   advance,
 *   createRunState,
 *   TestClock,
 * } from '@meitheal/workflows';
 *
 * // Customer follow-up: invoke → wait 2 days → branch → emit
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
 *       input: expr.object({ customerId: expr.ref('input.customerId') }),
 *       next: 'wait_two_days',
 *     },
 *     wait_two_days: {
 *       name: 'Wait two days',
 *       kind: 'wait',
 *       durationMs: 2 * 24 * 60 * 60 * 1000,
 *       next: 'check_engagement',
 *     },
 *     check_engagement: {
 *       kind: 'branch',
 *       cases: [{
 *         condition: expr.eq(expr.ref('input.engaged'), expr.lit(true)),
 *         goto: 'done',
 *       }],
 *       else: 'send_reminder',
 *     },
 *     send_reminder: {
 *       kind: 'emit',
 *       eventContractId: 'crm.followup-reminder',
 *       versionRange: '^1.0.0',
 *       payload: expr.object({ customerId: expr.ref('input.customerId') }),
 *       next: 'done',
 *     },
 *     done: { kind: 'succeed', output: expr.object({ status: expr.lit('ok') }) },
 *   },
 * });
 *
 * const ir = canonicalizeWorkflow(followUp);
 * const digest = await workflowDigest(ir);
 *
 * const clock = new TestClock(0);
 * let state = createRunState(ir, { customerId: 'c1', engaged: false });
 * let result = advance(ir, state, { type: 'start', id: 'evt_start1' }, clock.now());
 * // Host performs result.effects (invokeFunction, scheduleTimer, …) and feeds events back.
 * ```
 *
 * ## Semantics
 *
 * - **Loop policy:** static CFG cycles are rejected. Iteration is only via bounded `map`
 *   (≤ MAX_MAP_ITEMS). Interpreter also enforces MAX_STEP_VISITS per step.
 * - **No eval:** conditions and mappings are a closed expression AST; strings are data.
 * - **Time:** pass `now` into `advance`; use `TestClock` in tests. No `Date.now`.
 * - **Idempotency:** duplicate event ids (same `event.id`) do not double-advance.
 * - **Persistence:** run state is JSON-serializable; restore + continue is deterministic.
 * - **Out of scope here:** SQLite persistence, approvals UI, live auth — runner owns those.
 */

export {
  defineWorkflow,
  type WorkflowDefinition,
  type WorkflowDefinitionInput,
  type StepDef,
} from './define.js';
export { canonicalizeWorkflow } from './canonicalize.js';
export { validateWorkflowIR } from './validate.js';
export {
  validateWorkflowTypeCompat,
  type WorkflowContractCatalog,
  type WorkflowEventContract,
  type WorkflowFunctionContract,
} from './type-compat.js';
export { workflowDigest } from './digest.js';
export { workflowIrSchema, stepIrSchema } from './ir-schema.js';
export {
  expr,
  exprSchema,
  evalExpr,
  parsePath,
  measureExprDepth,
  countExprNodes,
  collectExprRefs,
  type Expr,
  type ExprLiteral,
  type ExprEvalContext,
  type ExprEvalResult,
  type ParsedPath,
} from './expression.js';
export { advance, createRunState, snapshotRunState } from './interpreter.js';
export { migrateRunState } from './migrate.js';
export { TestClock } from './clock.js';
export { freezeDeep, isDeepFrozen } from './freeze.js';
export { WorkflowAuthoringError } from './errors.js';
export {
  MAX_STEPS,
  MAX_PARALLEL_FANOUT,
  MAX_MAP_ITEMS,
  MAX_EXPR_DEPTH,
  MAX_EXPR_NODES,
  MAX_PATH_SEGMENTS,
  MAX_STRING_CONCAT_LEN,
  MAX_WAIT_MS,
  MAX_TIMEOUT_MS,
  MAX_RETRY_ATTEMPTS,
  MAX_BACKOFF_MS,
  MAX_INITIAL_BACKOFF_MS,
  MAX_VARIABLES,
  MAX_PROCESSED_EVENT_IDS,
  MAX_HISTORY,
  MAX_STEP_VISITS,
  MAX_TRIGGERS,
  MAX_BRANCH_CASES,
  MAX_NAME_LENGTH,
  MAX_LITERAL_STRING_LENGTH,
  STEP_ID_PATTERN,
  VAR_NAME_PATTERN,
  PATH_SEGMENT_PATTERN,
  WORKFLOW_ID_PATTERN,
} from './limits.js';
export type {
  WorkflowIR,
  StepIR,
  StepKind,
  TriggerIR,
  InputSchemaRefIR,
  RetryPolicyIR,
  RetryBackoff,
  OnErrorIR,
  ApproveOnDenyIR,
  CompensationFrame,
  ParallelBranchState,
  WorkflowDiagnostic,
  ValidationResult,
  DiagnosticSeverity,
  WorkflowRunState,
  StepRunState,
  StepRunStatus,
  RunStatus,
  WaitingKind,
  HistoryEntry,
  WorkflowEffect,
  WorkflowEvent,
  AdvanceResult,
  MigrateRunStateResult,
} from './types.js';
