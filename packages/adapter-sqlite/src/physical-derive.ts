import type { FieldIR, FieldTypeIR, SchemaIR, TableIR } from '@meitheal/schema';
import {
  physicalTableName,
  type PhysicalField,
  type PhysicalSchema,
  type PhysicalTable,
} from './physical.js';
import type { ValueType } from './value-codecs.js';

function fieldTypeToValueType(type: FieldTypeIR, nullable: boolean): ValueType {
  switch (type.kind) {
    case 'uuid':
      return nullable ? { type: 'uuid', nullable: true } : { type: 'uuid' };
    case 'text':
      return nullable ? { type: 'text', nullable: true } : { type: 'text' };
    case 'integer':
      return nullable ? { type: 'integer', nullable: true } : { type: 'integer' };
    case 'bigint':
      return nullable ? { type: 'bigint', nullable: true } : { type: 'bigint' };
    case 'decimal':
      return nullable
        ? { type: 'decimal', precision: type.precision, scale: type.scale, nullable: true }
        : { type: 'decimal', precision: type.precision, scale: type.scale };
    case 'boolean':
      return nullable ? { type: 'boolean', nullable: true } : { type: 'boolean' };
    case 'enum':
      return nullable
        ? { type: 'enum', values: [...type.values], nullable: true }
        : { type: 'enum', values: [...type.values] };
    case 'json':
      return nullable ? { type: 'json', nullable: true } : { type: 'json' };
    case 'timestamp':
      return nullable ? { type: 'timestamp', nullable: true } : { type: 'timestamp' };
    case 'date':
      return nullable ? { type: 'date', nullable: true } : { type: 'date' };
    default: {
      const _exhaustive: never = type;
      return _exhaustive;
    }
  }
}

function deriveField(field: FieldIR): PhysicalField {
  return {
    fieldId: field.id,
    column: field.id,
    type: fieldTypeToValueType(field.type, field.nullable),
    nullable: field.nullable,
    unique: field.unique,
  };
}

function deriveTable(table: TableIR, generation: number): PhysicalTable {
  const fields: Record<string, PhysicalField> = {};
  const fieldOrder: string[] = [];
  for (const field of table.fields) {
    fieldOrder.push(field.id);
    fields[field.id] = deriveField(field);
  }
  return {
    tableId: table.id,
    table: physicalTableName(table.id, generation),
    fieldOrder,
    fields,
    primaryKey: [...table.primaryKey],
  };
}

/**
 * Pure mapping from canonical SchemaIR + physical generation → PhysicalSchema.
 * Deterministic: table/field order follows the IR's canonical (id-sorted) order.
 */
export function derivePhysicalSchema(ir: SchemaIR, generation: number): PhysicalSchema {
  if (!Number.isInteger(generation) || generation < 1) {
    throw new Error(`physical generation must be an integer >= 1 (got ${generation})`);
  }
  const tables: Record<string, PhysicalTable> = {};
  for (const table of ir.tables) {
    tables[table.id] = deriveTable(table, generation);
  }
  return {
    schemaId: ir.id,
    version: ir.version,
    generation,
    tables,
  };
}
