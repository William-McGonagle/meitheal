import { SchemaId, isValidVersion } from '@meitheal/contracts';
import { SchemaAuthoringError } from './identifiers.js';
import type { TableDef } from './field-builder.js';
import { MAX_TABLES } from './limits.js';

export interface SchemaDefinitionInput {
  readonly id: string;
  readonly version: string;
  readonly tables: Readonly<Record<string, TableDef>>;
}

/**
 * Authoring-time schema definition. Call `canonicalizeSchema(def)` to produce immutable IR.
 *
 * @example
 * ```ts
 * const customers = defineSchema({
 *   id: 'crm.customers',
 *   version: '1.0.0',
 *   tables: {
 *     customers: table('customers', {
 *       id: 'tbl_customer',
 *       primaryKey: ['fld_id'],
 *       fields: {
 *         id: t.uuid({ id: 'fld_id' }).unique(),
 *         name: t.text({ id: 'fld_name' }),
 *       },
 *     }),
 *   },
 * });
 * ```
 */
export interface SchemaDefinition {
  readonly id: string;
  readonly version: string;
  readonly tables: Readonly<Record<string, TableDef>>;
  readonly __brand: 'SchemaDefinition';
}

export function defineSchema(input: SchemaDefinitionInput): SchemaDefinition {
  if (input === null || typeof input !== 'object') {
    throw new SchemaAuthoringError('defineSchema input must be an object', 'schema');
  }

  const idResult = SchemaId.safeParse(input.id);
  if (!idResult.success) {
    throw new SchemaAuthoringError(
      `schema id must be a lowercase dotted slug (got "${String(input.id)}")`,
      'schema.id',
    );
  }

  if (typeof input.version !== 'string' || !isValidVersion(input.version)) {
    throw new SchemaAuthoringError(
      `schema version must be a valid npm semver (got "${String(input.version)}")`,
      'schema.version',
    );
  }

  if (!input.tables || typeof input.tables !== 'object' || Array.isArray(input.tables)) {
    throw new SchemaAuthoringError('schema tables must be an object', 'schema.tables');
  }

  const keys = Object.keys(input.tables);
  if (keys.length === 0) {
    throw new SchemaAuthoringError('schema must declare at least one table', 'schema.tables');
  }
  if (keys.length > MAX_TABLES) {
    throw new SchemaAuthoringError(`schema exceeds ${MAX_TABLES} tables`, 'schema.tables');
  }

  for (const key of keys) {
    const tbl = input.tables[key];
    if (!tbl || typeof tbl !== 'object' || typeof tbl._name !== 'string') {
      throw new SchemaAuthoringError(
        `table "${key}" must be created with table()`,
        `schema.tables.${key}`,
      );
    }
    if (tbl._name !== key) {
      throw new SchemaAuthoringError(
        `table key "${key}" must match table() name "${tbl._name}"`,
        `schema.tables.${key}`,
      );
    }
  }

  return {
    id: idResult.data,
    version: input.version,
    tables: input.tables,
    __brand: 'SchemaDefinition',
  };
}
