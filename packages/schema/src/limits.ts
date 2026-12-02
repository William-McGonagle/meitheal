/**
 * Hard caps for schema authoring. Compilers and validators enforce these so manifests
 * stay bounded for DDL generation and runtime validation.
 */

export const MAX_TABLES = 64;
export const MAX_FIELDS_PER_TABLE = 128;
export const MAX_INDEXES_PER_TABLE = 32;
export const MAX_CHECKS_PER_TABLE = 32;
export const MAX_INDEX_COLUMNS = 8;
export const MAX_ENUM_VALUES = 64;
export const MAX_ENUM_VALUE_LENGTH = 64;
export const MAX_CONSTRAINT_DEPTH = 8;
export const MAX_CONSTRAINT_NODES = 64;
export const MAX_TEXT_DEFAULT_LENGTH = 4096;

/** Names (table/field/index/check): safe SQL-quotable identifiers. */
export const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/**
 * Stable IDs are author-declared and immutable across renames.
 * Prefixes: tbl_ / fld_ / idx_ / chk_
 */
export const TABLE_ID_PATTERN = /^tbl_[a-z][a-z0-9_]{0,58}$/;
export const FIELD_ID_PATTERN = /^fld_[a-z][a-z0-9_]{0,58}$/;
export const INDEX_ID_PATTERN = /^idx_[a-z][a-z0-9_]{0,58}$/;
export const CHECK_ID_PATTERN = /^chk_[a-z][a-z0-9_]{0,58}$/;

/** Reserved name/id prefix — platform-owned physical columns and metadata. */
export const RESERVED_PREFIX = '_platform_';

/** Decimal precision/scale bounds (exact; never float). */
export const MIN_DECIMAL_PRECISION = 1;
export const MAX_DECIMAL_PRECISION = 38;
export const MIN_DECIMAL_SCALE = 0;
