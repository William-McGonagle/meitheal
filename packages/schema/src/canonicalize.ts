import { SchemaId, isValidVersion } from '@meitheal/contracts';
import type { SchemaDefinition } from './define.js';
import type { CheckDef, IndexDef, TableDef } from './field-builder.js';
import { freezeDeep } from './freeze.js';
import { assertIdentifier, identifierError, SchemaAuthoringError } from './identifiers.js';
import {
  MAX_CHECKS_PER_TABLE,
  MAX_FIELDS_PER_TABLE,
  MAX_INDEX_COLUMNS,
  MAX_INDEXES_PER_TABLE,
  MAX_TABLES,
  RESERVED_PREFIX,
} from './limits.js';
import type {
  CheckConstraintIR,
  CheckIR,
  FieldIR,
  IndexIR,
  SchemaIR,
  TableIR,
} from './ir-types.js';

function byId<T extends { id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function defaultIndexName(id: string): string {
  return id.startsWith('idx_') ? id.slice(4) : id;
}

function defaultCheckName(id: string): string {
  return id.startsWith('chk_') ? id.slice(4) : id;
}

function buildIndexes(
  tableName: string,
  fieldIds: ReadonlySet<string>,
  defs: readonly IndexDef[] | undefined,
): IndexIR[] {
  if (!defs || defs.length === 0) return [];
  if (defs.length > MAX_INDEXES_PER_TABLE) {
    throw new SchemaAuthoringError(
      `table exceeds ${MAX_INDEXES_PER_TABLE} indexes`,
      `tables.${tableName}.indexes`,
    );
  }

  const out: IndexIR[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();

  for (let i = 0; i < defs.length; i++) {
    const def = defs[i]!;
    const path = `tables.${tableName}.indexes[${i}]`;
    assertIdentifier('indexId', def.id, `${path}.id`);
    if (seenIds.has(def.id)) {
      throw new SchemaAuthoringError(`duplicate index id "${def.id}"`, path);
    }
    seenIds.add(def.id);

    const name = def.name ?? defaultIndexName(def.id);
    assertIdentifier('name', name, `${path}.name`);
    if (name.toLowerCase().startsWith(RESERVED_PREFIX)) {
      throw new SchemaAuthoringError(`index name uses reserved prefix`, `${path}.name`);
    }
    if (seenNames.has(name)) {
      throw new SchemaAuthoringError(`duplicate index name "${name}"`, path);
    }
    seenNames.add(name);

    if (!Array.isArray(def.fields) || def.fields.length === 0) {
      throw new SchemaAuthoringError('index must list at least one field id', path);
    }
    if (def.fields.length > MAX_INDEX_COLUMNS) {
      throw new SchemaAuthoringError(`index exceeds ${MAX_INDEX_COLUMNS} columns`, path);
    }
    for (const fid of def.fields) {
      if (!fieldIds.has(fid)) {
        throw new SchemaAuthoringError(
          `index references unknown field id "${fid}"`,
          `${path}.fields`,
        );
      }
    }

    out.push({
      id: def.id,
      name,
      fieldIds: [...def.fields],
      unique: def.unique === true,
    });
  }

  return out.sort(byId);
}

function cloneConstraint(c: CheckConstraintIR): CheckConstraintIR {
  switch (c.kind) {
    case 'comparison':
      return { kind: 'comparison', fieldId: c.fieldId, op: c.op, value: c.value };
    case 'in-set':
      return { kind: 'in-set', fieldId: c.fieldId, values: [...c.values] };
    case 'not-null':
      return { kind: 'not-null', fieldId: c.fieldId };
    case 'length': {
      return {
        kind: 'length',
        fieldId: c.fieldId,
        ...(c.min !== undefined ? { min: c.min } : {}),
        ...(c.max !== undefined ? { max: c.max } : {}),
      };
    }
    case 'and':
      return { kind: 'and', children: c.children.map(cloneConstraint) };
    case 'or':
      return { kind: 'or', children: c.children.map(cloneConstraint) };
    case 'not':
      return { kind: 'not', child: cloneConstraint(c.child) };
  }
}

function buildChecks(tableName: string, defs: readonly CheckDef[] | undefined): CheckIR[] {
  if (!defs || defs.length === 0) return [];
  if (defs.length > MAX_CHECKS_PER_TABLE) {
    throw new SchemaAuthoringError(
      `table exceeds ${MAX_CHECKS_PER_TABLE} checks`,
      `tables.${tableName}.checks`,
    );
  }

  const out: CheckIR[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();

  for (let i = 0; i < defs.length; i++) {
    const def = defs[i]!;
    const path = `tables.${tableName}.checks[${i}]`;
    assertIdentifier('checkId', def.id, `${path}.id`);
    if (seenIds.has(def.id)) {
      throw new SchemaAuthoringError(`duplicate check id "${def.id}"`, path);
    }
    seenIds.add(def.id);

    const name = def.name ?? defaultCheckName(def.id);
    assertIdentifier('name', name, `${path}.name`);
    if (seenNames.has(name)) {
      throw new SchemaAuthoringError(`duplicate check name "${name}"`, path);
    }
    seenNames.add(name);

    if (!def.constraint || typeof def.constraint !== 'object') {
      throw new SchemaAuthoringError('check constraint AST is required', path);
    }

    out.push({
      id: def.id,
      name,
      constraint: cloneConstraint(def.constraint),
    });
  }

  return out.sort(byId);
}

function buildTable(def: TableDef): TableIR {
  const tableName = def._name;
  assertIdentifier('name', tableName, `tables.${tableName}`);
  assertIdentifier('tableId', def.id, `tables.${tableName}.id`);

  const fieldEntries = Object.entries(def.fields);
  if (fieldEntries.length === 0) {
    throw new SchemaAuthoringError('table must have at least one field', `tables.${tableName}`);
  }
  if (fieldEntries.length > MAX_FIELDS_PER_TABLE) {
    throw new SchemaAuthoringError(
      `table exceeds ${MAX_FIELDS_PER_TABLE} fields`,
      `tables.${tableName}.fields`,
    );
  }

  const fields: FieldIR[] = [];
  const seenFieldIds = new Set<string>();
  const seenFieldNames = new Set<string>();

  for (const [name, builder] of fieldEntries) {
    const nameErr = identifierError('name', name);
    if (nameErr) {
      throw new SchemaAuthoringError(nameErr, `tables.${tableName}.fields.${name}`);
    }
    if (seenFieldNames.has(name)) {
      throw new SchemaAuthoringError(`duplicate field name "${name}"`, `tables.${tableName}`);
    }
    seenFieldNames.add(name);

    if (!builder || typeof builder._build !== 'function') {
      throw new SchemaAuthoringError(
        `field "${name}" must be created with t.*`,
        `tables.${tableName}.fields.${name}`,
      );
    }

    const field = builder._build(name);
    if (seenFieldIds.has(field.id)) {
      throw new SchemaAuthoringError(
        `duplicate field id "${field.id}"`,
        `tables.${tableName}.fields.${name}`,
      );
    }
    seenFieldIds.add(field.id);
    fields.push(field);
  }

  fields.sort(byId);

  if (!Array.isArray(def.primaryKey) || def.primaryKey.length === 0) {
    throw new SchemaAuthoringError(
      'table primaryKey is required (non-empty list of field ids)',
      `tables.${tableName}.primaryKey`,
    );
  }
  const primaryKey = [...def.primaryKey];
  const seenPk = new Set<string>();
  for (const fid of primaryKey) {
    if (seenPk.has(fid)) {
      throw new SchemaAuthoringError(
        `duplicate primaryKey field id "${fid}"`,
        `tables.${tableName}.primaryKey`,
      );
    }
    seenPk.add(fid);
    if (!seenFieldIds.has(fid)) {
      throw new SchemaAuthoringError(
        `primaryKey references unknown field id "${fid}"`,
        `tables.${tableName}.primaryKey`,
      );
    }
  }

  const indexes = buildIndexes(tableName, seenFieldIds, def.indexes);
  const checks = buildChecks(tableName, def.checks);

  return {
    id: def.id,
    name: tableName,
    fields,
    primaryKey,
    indexes,
    checks,
  };
}

/**
 * Normalize a schema definition into canonical, deep-frozen SchemaIR.
 *
 * Normalization:
 * - tables/fields/indexes/checks sorted by stable id
 * - defaults filled (nullable=false, unique=false, onDelete=restrict, cascadeRisky)
 * - enum values and composite index column order preserved as authored
 * - no functions; plain JSON-serializable
 *
 * Throws SchemaAuthoringError on structural authoring mistakes.
 * Call `validateSchemaIR` for full semantic diagnostics (collects all errors).
 */
export function canonicalizeSchema(def: SchemaDefinition): SchemaIR {
  if (!def || def.__brand !== 'SchemaDefinition') {
    throw new SchemaAuthoringError('canonicalizeSchema expects defineSchema() output', 'schema');
  }

  const idResult = SchemaId.safeParse(def.id);
  if (!idResult.success) {
    throw new SchemaAuthoringError(`invalid schema id "${def.id}"`, 'schema.id');
  }
  if (!isValidVersion(def.version)) {
    throw new SchemaAuthoringError(`invalid schema version "${def.version}"`, 'schema.version');
  }

  const tableEntries = Object.entries(def.tables);
  if (tableEntries.length === 0) {
    throw new SchemaAuthoringError('schema must have at least one table', 'schema.tables');
  }
  if (tableEntries.length > MAX_TABLES) {
    throw new SchemaAuthoringError(`schema exceeds ${MAX_TABLES} tables`, 'schema.tables');
  }

  const tables: TableIR[] = [];
  const seenTableIds = new Set<string>();
  const seenTableNames = new Set<string>();

  for (const [key, tableDef] of tableEntries) {
    if (!tableDef || tableDef._name !== key) {
      throw new SchemaAuthoringError(
        `table key "${key}" must match table() name`,
        `schema.tables.${key}`,
      );
    }
    if (seenTableNames.has(tableDef._name)) {
      throw new SchemaAuthoringError(`duplicate table name "${tableDef._name}"`, 'schema.tables');
    }
    seenTableNames.add(tableDef._name);

    const built = buildTable(tableDef);
    if (seenTableIds.has(built.id)) {
      throw new SchemaAuthoringError(`duplicate table id "${built.id}"`, `schema.tables.${key}`);
    }
    seenTableIds.add(built.id);
    tables.push(built);
  }

  tables.sort(byId);

  const ir: SchemaIR = {
    id: idResult.data,
    version: def.version,
    tables,
  };

  return freezeDeep(ir);
}
