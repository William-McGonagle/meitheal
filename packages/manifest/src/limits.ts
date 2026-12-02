/**
 * Hard bounds for manifest authoring and validation.
 * Every list and string in a published manifest is capped.
 */

export const MANIFEST_VERSION = 1 as const;

export const MAX_NAME_LENGTH = 128;
export const MAX_STRING_LENGTH = 512;
export const MAX_PATH_LENGTH = 256;
export const MAX_CONFIG_KEYS = 64;
export const MAX_CONFIG_KEY_LENGTH = 64;
export const MAX_GRANTS = 128;
export const MAX_HTTP_ROUTES = 128;
export const MAX_CAPABILITY_REQUIREMENTS = 64;
export const MAX_FUNCTIONS = 128;
export const MAX_EVENTS = 128;
export const MAX_INTERFACES = 64;
export const MAX_SCHEMAS = 64;
export const MAX_WORKFLOWS = 64;
/** Mountable remote-UI views declared on an app (Phase 10). */
export const MAX_VIEWS = 64;
export const MAX_APP_DEPENDENCIES = 64;
export const MAX_CONTRACT_DEPENDENCIES = 256;
export const MAX_MIGRATION_FILES = 128;
export const MAX_SURFACE_SLOTS = 32;
export const MAX_INTERFACE_FUNCTIONS = 64;
/** Extensions per app, contributions per extension, per-slot bounds (Phase 11). */
export const MAX_EXTENSIONS = 64;
export const MAX_CONTRIBUTIONS_PER_EXTENSION = 16;
export const MAX_SLOT_ACTIONS = 16;
export const MAX_SLOT_CONTRIBUTIONS = 16;
export const MAX_INTERFACE_ADAPTERS = 8;
export const MAX_ROUTE_LENGTH = 128;
export const MAX_ROUTE_PARAMS = 8;
export const MAX_FUNCTION_ERRORS = 32;
export const MAX_ERROR_CODE_LENGTH = 64;
export const MAX_JSON_SCHEMA_DEPTH = 16;
export const MAX_JSON_SCHEMA_NODES = 256;
export const MAX_GENERATED_FILES = 256;
export const MAX_GENERATED_FILE_BYTES = 512_000;

/** Reserved name/id prefix — platform-owned. */
export const RESERVED_PREFIX = '_platform_';

/** Forbidden object keys (prototype pollution / constructor tricks). */
export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Entry-point / migration file name: relative, no `..`, no absolute paths. */
export const ENTRY_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;

/** Configuration key grammar. */
export const CONFIG_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** Surface slot name grammar (UI protocol–friendly identifiers). */
export const SURFACE_SLOT_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

/** Generated TypeScript identifier: after sanitization. */
export const TS_IDENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
