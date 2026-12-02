/**
 * `@meitheal/schema` — portable schema DSL, canonical IR, digest, diff, and validators.
 *
 * ## Authoring API
 *
 * Every table and field has a **stable ID** (author-declared) separate from its mutable **name**,
 * so renames are detectable across versions.
 *
 * ```ts
 * import { defineSchema, table, t, check, canonicalizeSchema, schemaDigest } from '@meitheal/schema';
 *
 * const def = defineSchema({
 *   id: 'crm.customers',
 *   version: '1.0.0',
 *   tables: {
 *     customers: table('customers', {
 *       id: 'tbl_customer',
 *       primaryKey: ['fld_id'],
 *       fields: {
 *         id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
 *         name: t.text({ id: 'fld_name' }),
 *         balance: t.decimal({ id: 'fld_balance', precision: 19, scale: 4 }).default('0'),
 *         status: t.enum({ id: 'fld_status', values: ['active', 'inactive'] }).default('active'),
 *         ownerId: t.uuid({ id: 'fld_owner' }).references({ kind: 'platform-user' }),
 *         orgId: t.uuid({ id: 'fld_org' }).nullable()
 *           .references({ kind: 'same-db', tableId: 'tbl_org', onDelete: 'set-null' }),
 *         createdAt: t.timestamp({ id: 'fld_created' }).default('now'),
 *       },
 *       indexes: [{ id: 'idx_name', fields: ['fld_name'] }],
 *       checks: [{ id: 'chk_balance', constraint: check.gte('fld_balance', '0') }],
 *     }),
 *   },
 * });
 *
 * const ir = canonicalizeSchema(def);
 * const digest = await schemaDigest(ir);
 * ```
 *
 * ## Semantics decisions
 *
 * - **Primary key**: required in the authoring DSL (`primaryKey: [...]`); appears in canonical IR.
 *   Changing a primary key is a breaking diff. PK fields must be non-nullable and keyable
 *   (uuid/text/integer/bigint/enum/date/timestamp).
 * - **Order-insensitive** (sorted by stable id in IR): tables, fields, indexes, checks.
 * - **Order-sensitive** (preserved): enum values, composite index / primaryKey column order, check and/or children.
 * - **Reserved prefix**: `_platform_` rejected on names and ids.
 * - **Name grammar**: `[A-Za-z_][A-Za-z0-9_]{0,62}` — SQL keywords are allowed as names
 *   (compilers must quote); unicode, quotes, spaces, and overlong names are rejected.
 * - **Check grammar**: comparison / in-set / not-null / length / and / or / not.
 *   Regex is NOT allowed. Depth ≤ 8, nodes ≤ 64. No raw SQL.
 * - **References**: same-db (by table id), cross-db (schema slug + table id, binding later),
 *   platform-user. Cascade is allowed but reported as risky.
 * - **Decimals**: exact string wire encoding; never float.
 */

export { defineSchema, type SchemaDefinition, type SchemaDefinitionInput } from './define.js';
export {
  table,
  t,
  FieldBuilder,
  type FieldOptions,
  type DecimalOptions,
  type EnumOptions,
  type FieldDefault,
  type ReferenceInput,
  type IndexDef,
  type CheckDef,
  type TableDef,
} from './field-builder.js';
export { check } from './constraints.js';
export { canonicalizeSchema } from './canonicalize.js';
export { validateSchemaIR } from './validate.js';
export { schemaDigest } from './digest.js';
export { schemaIrSchema } from './ir-schema.js';
export {
  diffSchemas,
  type SchemaChange,
  type SchemaDiff,
  type ChangeClassification,
  type SemverBump,
} from './diff.js';
export {
  createRecordValidators,
  type SchemaValidators,
  type TableValidators,
} from './validators.js';
export {
  describeSchema,
  type SchemaTypeMeta,
  type TableTypeMeta,
  type FieldTypeMeta,
  type WireType,
} from './describe.js';
export {
  materializeDefaults,
  findTableByName,
  findTableById,
  type DefaultValueProvider,
  type MaterializeOptions,
} from './defaults.js';
export { freezeDeep, isDeepFrozen } from './freeze.js';
export { SchemaAuthoringError, identifierError, isReserved } from './identifiers.js';
export {
  MAX_TABLES,
  MAX_FIELDS_PER_TABLE,
  MAX_INDEXES_PER_TABLE,
  MAX_CHECKS_PER_TABLE,
  MAX_INDEX_COLUMNS,
  MAX_ENUM_VALUES,
  MAX_CONSTRAINT_DEPTH,
  MAX_CONSTRAINT_NODES,
  NAME_PATTERN,
  TABLE_ID_PATTERN,
  FIELD_ID_PATTERN,
  INDEX_ID_PATTERN,
  CHECK_ID_PATTERN,
  RESERVED_PREFIX,
} from './limits.js';
export type {
  SchemaIR,
  TableIR,
  FieldIR,
  IndexIR,
  CheckIR,
  FieldTypeIR,
  FieldTypeKind,
  DefaultValueIR,
  ReferenceIR,
  OnDeleteAction,
  CheckConstraintIR,
  SchemaDiagnostic,
  ValidationResult,
  DiagnosticSeverity,
} from './ir-types.js';
