/**
 * Hard bounds for the portable query AST. Enforced by Zod validation and helpers.
 * Compilers and gateways MUST reject queries that exceed these; never silently truncate.
 */

/** Maximum nesting depth of filter/include trees (root counts as 1). */
export const MAX_AST_DEPTH = 16;

/** Maximum total AST nodes across filters, includes and batch items. */
export const MAX_AST_NODES = 256;

/** Maximum elements in an `in` filter list. */
export const MAX_IN_LIST_SIZE = 64;

/** Maximum explicitly selected field IDs. */
export const MAX_SELECTED_FIELDS = 128;

/** Maximum order-by clauses before primary-key tiebreak. */
export const MAX_ORDERINGS = 8;

/** Maximum aggregate expressions in one aggregate operation. */
export const MAX_AGGREGATES = 16;

/** Maximum create/update/delete items in one batch. */
export const MAX_BATCH_SIZE = 50;

/** Maximum nested include/relation depth (root include level is 1). Spec 06.05: ≤ 2. */
export const MAX_INCLUDE_DEPTH = 2;

/** Maximum includes at any single level. */
export const MAX_INCLUDES_PER_LEVEL = 8;

/** Maximum child rows loaded for one parent key on a has-many include. */
export const MAX_INCLUDE_ROWS_PER_PARENT = 100;

/** Hard budget on total rows fetched across all include batches for one root query. */
export const MAX_INCLUDE_TOTAL_ROWS = 2000;

/** Maximum keys in one `resolveRefs` / cross-db batch. */
export const MAX_RESOLVE_REFS_KEYS = MAX_IN_LIST_SIZE;

/** Maximum UTF-16 code units in a text/json-string literal. */
export const MAX_TEXT_LITERAL_LENGTH = 8192;

/** Maximum bytes of a serialized JSON literal (canonical form). */
export const MAX_JSON_LITERAL_NODES = 256;

/** Default page size for findMany when limit is omitted. */
export const DEFAULT_PAGE_SIZE = 100;

/** Maximum page size for findMany. */
export const MAX_PAGE_SIZE = 1000;

/** Maximum length of an opaque cursor string. */
export const MAX_CURSOR_LENGTH = 2048;

/** Cursor payload format version tag. */
export const CURSOR_VERSION = 1;

/** Maximum length of a stable ID (table / field / reference). */
export const MAX_STABLE_ID_LENGTH = 128;

/** Maximum entries in a create/update data map. */
export const MAX_DATA_FIELDS = 128;
