/**
 * Hard caps for workflow authoring and the portable interpreter.
 * Keep manifests and run state bounded for validation, digests, and durable hosts.
 */

/** Maximum steps in one workflow IR. */
export const MAX_STEPS = 64;

/** Maximum parallel fan-out children. */
export const MAX_PARALLEL_FANOUT = 8;

/** Maximum items a `map` step may iterate. */
export const MAX_MAP_ITEMS = 32;

/** Maximum expression AST nesting depth. */
export const MAX_EXPR_DEPTH = 8;

/** Maximum expression AST nodes. */
export const MAX_EXPR_NODES = 64;

/** Maximum path segments after the root (`input` / `vars` / …). */
export const MAX_PATH_SEGMENTS = 16;

/** Maximum concatenated string length from `concat`. */
export const MAX_STRING_CONCAT_LEN = 1024;

/** Maximum wait / timer duration (30 days). */
export const MAX_WAIT_MS = 30 * 24 * 60 * 60 * 1000;

/** Maximum per-step execution timeout. */
export const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** Maximum retry attempts (including the first try). */
export const MAX_RETRY_ATTEMPTS = 10;

/** Maximum backoff delay between retries. */
export const MAX_BACKOFF_MS = 60 * 60 * 1000;

/** Maximum initial backoff delay. */
export const MAX_INITIAL_BACKOFF_MS = 60 * 60 * 1000;

/** Maximum variables set via `setVariable`. */
export const MAX_VARIABLES = 64;

/** Maximum processed event ids retained for idempotency. */
export const MAX_PROCESSED_EVENT_IDS = 256;

/** Maximum history entries retained in run state. */
export const MAX_HISTORY = 512;

/**
 * Hard runtime visit cap per step ID.
 * Loop policy: static CFG cycles are rejected; iteration is only via bounded `map`.
 * This cap is defense-in-depth if a host feeds unexpected events.
 */
export const MAX_STEP_VISITS = 64;

/** Maximum triggers on one workflow. */
export const MAX_TRIGGERS = 8;

/** Maximum branch cases (excluding else). */
export const MAX_BRANCH_CASES = 16;

/** Maximum display-name / message length. */
export const MAX_NAME_LENGTH = 128;

/** Maximum literal string length in expressions. */
export const MAX_LITERAL_STRING_LENGTH = 4096;

/**
 * Stable step ID grammar (author-declared, immutable across renames).
 * Distinct from optional display `name`.
 */
export const STEP_ID_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** Variable name grammar for `setVariable` / `vars.*`. */
export const VAR_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * JSON-pointer-like path segment: identifier or non-negative integer index.
 * Full refs: `input.x`, `vars.y`, `event.payload.id`, `steps.<stepId>.output.z`.
 */
export const PATH_SEGMENT_PATTERN = /^(?:[A-Za-z_][A-Za-z0-9_]{0,63}|0|[1-9][0-9]{0,5})$/;

/** Workflow ID: AppId-style lowercase dotted slug. */
export const WORKFLOW_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}(\.[a-z][a-z0-9-]{0,63}){0,7}$/;
