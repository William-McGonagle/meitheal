/**
 * Hard caps for UI trees, patches and action payloads.
 * Enforced by validateUiTree / applyPatch / message schemas — never bypassed by renderers.
 */

/** Maximum nesting depth of a UI tree (root = depth 1). */
export const MAX_TREE_DEPTH = 32;

/** Maximum total nodes in a single tree. */
export const MAX_NODE_COUNT = 2_000;

/** Maximum children on any single node. */
export const MAX_CHILDREN_PER_NODE = 64;

/** Maximum length of any string prop or text leaf. */
export const MAX_STRING_LENGTH = 4_096;

/** Maximum table rows per Table node. */
export const MAX_TABLE_ROWS = 500;

/** Maximum table columns per Table node. */
export const MAX_TABLE_COLUMNS = 32;

/** Maximum UTF-8 byte length of action `args` after canonical JSON serialization. */
export const MAX_ACTION_ARGS_BYTES = 8_192;

/** Maximum operations in a single patch message. */
export const MAX_PATCH_OPS = 100;

/** Maximum UTF-8 byte length of the entire serialized tree (canonical JSON). */
export const MAX_SERIALIZED_BYTES = 512_000;

/** Maximum nesting depth for action args / form values JSON. */
export const MAX_JSON_DEPTH = 16;

/** Maximum entries in a formState / Select options list. */
export const MAX_FORM_FIELDS = 128;

/** Maximum Select options. */
export const MAX_SELECT_OPTIONS = 64;

/** Maximum Tabs items. */
export const MAX_TAB_ITEMS = 32;

/** Maximum List items (children or items prop). */
export const MAX_LIST_ITEMS = 200;

/** Maximum length of a stable node id. */
export const MAX_NODE_ID_LENGTH = 64;

/** Maximum length of an action id. */
export const MAX_ACTION_ID_LENGTH = 64;

/** Maximum length of an internal route path. */
export const MAX_ROUTE_LENGTH = 512;

/** Maximum toast message length. */
export const MAX_TOAST_LENGTH = 500;

/** Maximum Dialog nesting depth (a Dialog's ancestor Dialog count + 1). */
export const MAX_DIALOG_DEPTH = 2;

/** Maximum decoded byte length for Image `kind: 'data'` payloads. */
export const MAX_IMAGE_DATA_BYTES = 32_768;

/** Maximum base64 character length for Image data sources (covers padding). */
export const MAX_IMAGE_BASE64_LENGTH = Math.ceil(MAX_IMAGE_DATA_BYTES / 3) * 4 + 4;

/** Maximum length of an Image artifact-relative path. */
export const MAX_IMAGE_PATH_LENGTH = 512;

/** Maximum Grid children (also bounded by MAX_CHILDREN_PER_NODE). */
export const MAX_GRID_CHILDREN = 64;

/** Maximum Dialog content children. */
export const MAX_DIALOG_CHILDREN = 32;
