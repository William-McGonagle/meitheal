/** Hard caps for adapter IR so manifests stay bounded and deterministic. */

export const ADAPTER_IR_VERSION = 1 as const;

/** Max field mappings per table adapter. */
export const MAX_ADAPTER_FIELDS_PER_TABLE = 256;

/** Max value-map cases per `map` mapping. */
export const MAX_MAP_CASES = 64;

/** Max coalesce operands. */
export const MAX_COALESCE_ARGS = 8;

/** Max tables in one adapter. */
export const MAX_ADAPTER_TABLES = 64;

export const MAX_STABLE_ID_LENGTH = 128;

/** Stable id grammar (matches query/schema portable IDs). */
export const STABLE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/;
