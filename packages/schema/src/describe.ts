import type { FieldIR, FieldTypeIR, ReferenceIR, SchemaIR } from './ir-types.js';

export type WireType =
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

export interface FieldTypeMeta {
  readonly wireType: WireType;
  /** TypeScript-ish type string for typegen consumers. */
  readonly tsType: string;
  readonly nullable: boolean;
  readonly hasDefault: boolean;
  readonly unique: boolean;
  readonly references?: {
    readonly kind: ReferenceIR['kind'];
    readonly schemaId?: string;
    readonly tableId?: string;
    readonly onDelete: ReferenceIR['onDelete'];
  };
  readonly enumValues?: readonly string[];
  readonly precision?: number;
  readonly scale?: number;
}

export interface TableTypeMeta {
  readonly id: string;
  readonly name: string;
  /** Primary-key field stable IDs (canonical order). */
  readonly primaryKey: readonly string[];
  readonly fields: Readonly<Record<string, FieldTypeMeta>>;
}

export interface SchemaTypeMeta {
  readonly id: string;
  readonly version: string;
  readonly tables: Readonly<Record<string, TableTypeMeta>>;
}

function tsTypeFor(type: FieldTypeIR): string {
  switch (type.kind) {
    case 'uuid':
      return 'string';
    case 'text':
      return 'string';
    case 'integer':
      return 'number';
    case 'bigint':
      return 'string'; // wire bigint
    case 'decimal':
      return 'string'; // wire decimal
    case 'boolean':
      return 'boolean';
    case 'enum':
      return type.values.map((v) => JSON.stringify(v)).join(' | ');
    case 'json':
      return 'unknown';
    case 'timestamp':
      return 'string';
    case 'date':
      return 'string';
  }
}

function fieldMeta(field: FieldIR): FieldTypeMeta {
  const meta: FieldTypeMeta = {
    wireType: field.type.kind,
    tsType: tsTypeFor(field.type),
    nullable: field.nullable,
    hasDefault: field.default !== undefined,
    unique: field.unique,
  };

  if (field.type.kind === 'enum') {
    return { ...meta, enumValues: [...field.type.values] };
  }
  if (field.type.kind === 'decimal') {
    return { ...meta, precision: field.type.precision, scale: field.type.scale };
  }
  if (field.references) {
    const ref = field.references;
    const references: FieldTypeMeta['references'] = {
      kind: ref.kind,
      onDelete: ref.onDelete,
      ...(ref.kind === 'same-db' || ref.kind === 'cross-db' ? { tableId: ref.tableId } : {}),
      ...(ref.kind === 'cross-db' ? { schemaId: ref.schemaId } : {}),
    };
    return { ...meta, references };
  }
  return meta;
}

/**
 * Type-metadata structure for future typegen: table → field → wire/ts types, nullability, refs.
 */
export function describeSchema(ir: SchemaIR): SchemaTypeMeta {
  const tables: Record<string, TableTypeMeta> = {};
  for (const table of ir.tables) {
    const fields: Record<string, FieldTypeMeta> = {};
    for (const field of table.fields) {
      fields[field.name] = fieldMeta(field);
    }
    tables[table.name] = {
      id: table.id,
      name: table.name,
      primaryKey: [...table.primaryKey],
      fields,
    };
  }
  return { id: ir.id, version: ir.version, tables };
}
