import type { FieldId, TableId } from './ids.js';
import type { FieldWireType } from './literals.js';

/**
 * Reference metadata carried on {@link FieldView} so `@meitheal/query` can resolve
 * include edges without depending on `@meitheal/schema`.
 */
export type ReferenceView =
  | {
      readonly kind: 'same-db';
      readonly tableId: TableId;
      readonly onDelete: 'restrict' | 'set-null' | 'cascade';
    }
  | {
      readonly kind: 'cross-db';
      readonly schemaId: string;
      readonly tableId: TableId;
      readonly onDelete: 'restrict' | 'set-null' | 'cascade';
    }
  | {
      readonly kind: 'platform-user';
      readonly onDelete: 'restrict' | 'set-null' | 'cascade';
    };

/**
 * Minimal schema view supplied by the caller (gateway / schema package).
 * `@meitheal/query` has no dependency on `@meitheal/schema`.
 */
export interface FieldView {
  readonly wireType: FieldWireType;
  readonly nullable: boolean;
  readonly primaryKey: boolean;
  /** When false, using the field in a filter is a validation error. */
  readonly filterable: boolean;
  /** When false, using the field in orderBy is a validation error. */
  readonly sortable: boolean;
  /** Present when the field is a declared reference (FK / logical ref). */
  readonly references?: ReferenceView;
}

export interface TableView {
  readonly fields: Readonly<Record<string, FieldView>>;
}

export interface SchemaView {
  readonly tables: Readonly<Record<string, TableView>>;
}

export function getTable(view: SchemaView, table: TableId): TableView | undefined {
  return view.tables[table];
}

export function getField(view: SchemaView, table: TableId, field: FieldId): FieldView | undefined {
  return view.tables[table]?.fields[field];
}

export function primaryKeyFields(view: SchemaView, table: TableId): FieldId[] {
  const t = view.tables[table];
  if (!t) return [];
  const pks: FieldId[] = [];
  for (const [id, field] of Object.entries(t.fields)) {
    if (field.primaryKey) pks.push(id as FieldId);
  }
  // Stable order by field id for deterministic tiebreak.
  pks.sort();
  return pks;
}
