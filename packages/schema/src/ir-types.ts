/**
 * Canonical Schema IR — plain JSON-serializable, no functions.
 *
 * Order semantics (documented for digests / diffs):
 * - Tables, fields, indexes, and checks are stored sorted by stable `id`
 *   (declaration order is not semantically meaningful).
 * - Enum `values` order IS semantically meaningful and preserved.
 * - Composite index `fieldIds` order IS semantically meaningful and preserved.
 * - Table `primaryKey` field-id order IS semantically meaningful and preserved.
 * - Check constraint child order in and/or IS semantically meaningful (short-circuit
 *   is not claimed; order is preserved for deterministic digests).
 * - No raw SQL strings appear anywhere in the IR.
 */

export type FieldTypeKind =
  | 'uuid'
  | 'text'
  | 'integer'
  | 'bigint'
  | 'decimal'
  | 'boolean'
  | 'enum'
  | 'json'
  | 'timestamp'
  | 'date';

export type FieldTypeIR =
  | { readonly kind: 'uuid' }
  | { readonly kind: 'text' }
  | { readonly kind: 'integer' }
  | { readonly kind: 'bigint' }
  | { readonly kind: 'decimal'; readonly precision: number; readonly scale: number }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'enum'; readonly values: readonly string[] }
  | { readonly kind: 'json' }
  | { readonly kind: 'timestamp' }
  | { readonly kind: 'date' };

/** Deterministic constant, or a generated default evaluated by the trusted side. */
export type DefaultValueIR =
  | { readonly kind: 'literal'; readonly value: string | number | boolean }
  | { readonly kind: 'generated'; readonly value: 'uuid' | 'now' };

export type OnDeleteAction = 'restrict' | 'set-null' | 'cascade';

export type ReferenceIR =
  | {
      readonly kind: 'same-db';
      readonly tableId: string;
      readonly onDelete: OnDeleteAction;
      readonly cascadeRisky: boolean;
    }
  | {
      readonly kind: 'cross-db';
      readonly schemaId: string;
      readonly tableId: string;
      readonly onDelete: OnDeleteAction;
      readonly cascadeRisky: boolean;
    }
  | {
      readonly kind: 'platform-user';
      readonly onDelete: OnDeleteAction;
      readonly cascadeRisky: boolean;
    };

export interface FieldIR {
  readonly id: string;
  readonly name: string;
  readonly type: FieldTypeIR;
  readonly nullable: boolean;
  readonly unique: boolean;
  readonly default?: DefaultValueIR;
  readonly references?: ReferenceIR;
}

export interface IndexIR {
  readonly id: string;
  readonly name: string;
  /** Column order is semantically meaningful for composite indexes. */
  readonly fieldIds: readonly string[];
  readonly unique: boolean;
}

/**
 * Bounded declarative check-constraint AST.
 * Regex is NOT allowed (no pattern matching in the safe grammar).
 */
export type CheckConstraintIR =
  | {
      readonly kind: 'comparison';
      readonly fieldId: string;
      readonly op: 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte';
      readonly value: string | number | boolean;
    }
  | {
      readonly kind: 'in-set';
      readonly fieldId: string;
      readonly values: readonly (string | number | boolean)[];
    }
  | { readonly kind: 'not-null'; readonly fieldId: string }
  | {
      readonly kind: 'length';
      readonly fieldId: string;
      readonly min?: number;
      readonly max?: number;
    }
  | { readonly kind: 'and'; readonly children: readonly CheckConstraintIR[] }
  | { readonly kind: 'or'; readonly children: readonly CheckConstraintIR[] }
  | { readonly kind: 'not'; readonly child: CheckConstraintIR };

export interface CheckIR {
  readonly id: string;
  readonly name: string;
  readonly constraint: CheckConstraintIR;
}

/**
 * Primary-key field IDs must be non-empty, unique within the key, reference
 * existing fields of this table, and each field must be non-nullable with a
 * keyable type (uuid/text/integer/bigint/enum/date/timestamp — not json/decimal/boolean).
 */
export interface TableIR {
  readonly id: string;
  readonly name: string;
  readonly fields: readonly FieldIR[];
  /** Non-empty; order is the physical PRIMARY KEY column order. */
  readonly primaryKey: readonly string[];
  readonly indexes: readonly IndexIR[];
  readonly checks: readonly CheckIR[];
}

export interface SchemaIR {
  readonly id: string;
  readonly version: string;
  readonly tables: readonly TableIR[];
}

export type DiagnosticSeverity = 'error' | 'warning';

export interface SchemaDiagnostic {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly severity: DiagnosticSeverity;
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly diagnostics: readonly SchemaDiagnostic[];
}
