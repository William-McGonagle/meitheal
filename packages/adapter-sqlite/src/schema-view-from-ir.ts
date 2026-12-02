/**
 * Build a {@link SchemaView} (with reference metadata) from SchemaIR.
 * Reference edges are required for include / resolveRefs validation (06.05).
 */

import {
  tableIdSchema,
  type FieldWireType,
  type ReferenceView,
  type SchemaView,
} from '@meitheal/query';
import type { FieldIR, FieldTypeIR, SchemaIR } from '@meitheal/schema';

function wireFromFieldType(type: FieldTypeIR): FieldWireType {
  switch (type.kind) {
    case 'uuid':
      return 'uuid';
    case 'text':
    case 'enum':
    case 'date':
      return 'text';
    case 'integer':
      return 'integer';
    case 'bigint':
      return 'bigint';
    case 'decimal':
      return 'decimal';
    case 'boolean':
      return 'boolean';
    case 'timestamp':
      return 'timestamp';
    case 'json':
      return 'json';
    default: {
      const _e: never = type;
      return _e;
    }
  }
}

function referenceFromField(field: FieldIR): ReferenceView | undefined {
  const ref = field.references;
  if (!ref) return undefined;
  if (ref.kind === 'same-db') {
    return {
      kind: 'same-db',
      tableId: tableIdSchema.parse(ref.tableId),
      onDelete: ref.onDelete,
    };
  }
  if (ref.kind === 'cross-db') {
    return {
      kind: 'cross-db',
      schemaId: ref.schemaId,
      tableId: tableIdSchema.parse(ref.tableId),
      onDelete: ref.onDelete,
    };
  }
  return { kind: 'platform-user', onDelete: ref.onDelete };
}

/** SchemaView with references for include planning (preferred for 06.05). */
export function schemaIrToSchemaView(ir: SchemaIR): SchemaView {
  const tables: Record<
    string,
    { fields: Record<string, SchemaView['tables'][string]['fields'][string]> }
  > = {};
  for (const table of ir.tables) {
    const pk = new Set(table.primaryKey);
    const fields: Record<string, SchemaView['tables'][string]['fields'][string]> = {};
    for (const field of table.fields) {
      const wireType = wireFromFieldType(field.type);
      const references = referenceFromField(field);
      fields[field.id] = {
        wireType,
        nullable: field.nullable,
        primaryKey: pk.has(field.id),
        filterable: wireType !== 'json',
        sortable: wireType !== 'json' && wireType !== 'boolean',
        ...(references !== undefined ? { references } : {}),
      };
    }
    tables[table.id] = { fields };
  }
  return { tables };
}
