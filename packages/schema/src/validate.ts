import { SchemaId, isValidVersion } from '@meitheal/contracts';
import { validateDefaultForType } from './defaults-validate.js';
import { identifierError, isReserved } from './identifiers.js';
import { schemaIrSchema } from './ir-schema.js';
import {
  MAX_CHECKS_PER_TABLE,
  MAX_CONSTRAINT_DEPTH,
  MAX_CONSTRAINT_NODES,
  MAX_FIELDS_PER_TABLE,
  MAX_INDEX_COLUMNS,
  MAX_INDEXES_PER_TABLE,
  MAX_TABLES,
} from './limits.js';
import type {
  CheckConstraintIR,
  FieldIR,
  FieldTypeKind,
  SchemaDiagnostic,
  SchemaIR,
  TableIR,
  ValidationResult,
} from './ir-types.js';

/** Field types allowed as primary-key columns (not json/decimal/boolean). */
const PRIMARY_KEY_TYPES = new Set<FieldTypeKind>([
  'uuid',
  'text',
  'integer',
  'bigint',
  'enum',
  'date',
  'timestamp',
]);

function diag(
  code: string,
  path: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): SchemaDiagnostic {
  return { code, path, message, severity };
}

function walkConstraint(
  node: CheckConstraintIR,
  path: string,
  fieldIds: ReadonlySet<string>,
  depth: number,
  counter: { nodes: number },
  out: SchemaDiagnostic[],
): void {
  counter.nodes += 1;
  if (counter.nodes > MAX_CONSTRAINT_NODES) {
    out.push(
      diag('CONSTRAINT_TOO_LARGE', path, `check constraint exceeds ${MAX_CONSTRAINT_NODES} nodes`),
    );
    return;
  }
  if (depth > MAX_CONSTRAINT_DEPTH) {
    out.push(
      diag('CONSTRAINT_TOO_DEEP', path, `check constraint exceeds depth ${MAX_CONSTRAINT_DEPTH}`),
    );
    return;
  }

  switch (node.kind) {
    case 'comparison':
    case 'in-set':
    case 'not-null':
    case 'length': {
      if (!fieldIds.has(node.fieldId)) {
        out.push(
          diag(
            'CONSTRAINT_UNKNOWN_FIELD',
            path,
            `constraint references unknown field id "${node.fieldId}"`,
          ),
        );
      }
      if (node.kind === 'length') {
        if (node.min === undefined && node.max === undefined) {
          out.push(diag('CONSTRAINT_EMPTY_LENGTH', path, 'length constraint needs min and/or max'));
        }
        if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
          out.push(diag('CONSTRAINT_INVALID_LENGTH', path, 'length min must be ≤ max'));
        }
      }
      if (node.kind === 'in-set' && node.values.length === 0) {
        out.push(diag('CONSTRAINT_EMPTY_IN_SET', path, 'in-set must have at least one value'));
      }
      break;
    }
    case 'and':
    case 'or': {
      if (node.children.length === 0) {
        out.push(diag('CONSTRAINT_EMPTY_GROUP', path, `${node.kind} requires children`));
      }
      for (let i = 0; i < node.children.length; i++) {
        walkConstraint(
          node.children[i]!,
          `${path}.children[${i}]`,
          fieldIds,
          depth + 1,
          counter,
          out,
        );
      }
      break;
    }
    case 'not':
      walkConstraint(node.child, `${path}.child`, fieldIds, depth + 1, counter, out);
      break;
    default:
      out.push(
        diag('CONSTRAINT_UNKNOWN_KIND', path, 'unknown constraint kind (regex not allowed)'),
      );
  }
}

function validateField(
  field: FieldIR,
  tablePath: string,
  tableIds: ReadonlySet<string>,
  out: SchemaDiagnostic[],
): void {
  const path = `${tablePath}.fields.${field.id}`;

  const idErr = identifierError('fieldId', field.id);
  if (idErr) out.push(diag('INVALID_FIELD_ID', `${path}.id`, idErr));
  const nameErr = identifierError('name', field.name);
  if (nameErr) out.push(diag('INVALID_FIELD_NAME', `${path}.name`, nameErr));
  if (isReserved(field.name) || isReserved(field.id)) {
    out.push(diag('RESERVED_IDENTIFIER', path, 'field uses reserved _platform_ prefix'));
  }

  if (field.type.kind === 'decimal') {
    if (field.type.scale > field.type.precision) {
      out.push(diag('INVALID_DECIMAL', `${path}.type`, 'decimal scale must be ≤ precision'));
    }
  }

  if (field.type.kind === 'enum') {
    const seen = new Set<string>();
    for (const v of field.type.values) {
      if (seen.has(v)) {
        out.push(diag('DUPLICATE_ENUM_VALUE', `${path}.type`, `duplicate enum value "${v}"`));
      }
      seen.add(v);
    }
  }

  if (field.default !== undefined) {
    const msg = validateDefaultForType(field.type, field.default);
    if (msg) out.push(diag('INVALID_DEFAULT', `${path}.default`, msg));
  }

  if (field.references) {
    const ref = field.references;
    const refPath = `${path}.references`;

    if (ref.onDelete === 'set-null' && !field.nullable) {
      out.push(
        diag(
          'SET_NULL_NON_NULLABLE',
          refPath,
          'onDelete set-null requires the field to be nullable',
        ),
      );
    }

    if (ref.cascadeRisky !== (ref.onDelete === 'cascade')) {
      out.push(
        diag('CASCADE_FLAG_MISMATCH', refPath, 'cascadeRisky must be true iff onDelete is cascade'),
      );
    }

    if (ref.onDelete === 'cascade') {
      out.push(
        diag(
          'RISKY_CASCADE',
          refPath,
          'onDelete cascade is explicitly flagged as risky',
          'warning',
        ),
      );
    }

    if (ref.kind === 'same-db') {
      const tidErr = identifierError('tableId', ref.tableId);
      if (tidErr) out.push(diag('INVALID_REF_TABLE_ID', refPath, tidErr));
      else if (!tableIds.has(ref.tableId)) {
        out.push(
          diag(
            'MISSING_REF_TARGET',
            refPath,
            `same-db reference target table "${ref.tableId}" does not exist in this schema`,
          ),
        );
      }
    } else if (ref.kind === 'cross-db') {
      const sid = SchemaId.safeParse(ref.schemaId);
      if (!sid.success) {
        out.push(diag('INVALID_CROSS_DB_SCHEMA', refPath, 'cross-db schemaId must be a slug'));
      }
      const tidErr = identifierError('tableId', ref.tableId);
      if (tidErr) out.push(diag('INVALID_REF_TABLE_ID', refPath, tidErr));
      // Target existence is resolved via binding later — not validated here.
    }
    // platform-user: no local target to resolve
  }
}

function findReferenceCycles(tables: readonly TableIR[]): string[][] {
  const edges = new Map<string, string[]>();
  for (const t of tables) {
    const targets: string[] = [];
    for (const f of t.fields) {
      if (f.references?.kind === 'same-db') {
        targets.push(f.references.tableId);
      }
    }
    edges.set(t.id, targets);
  }

  const cycles: string[][] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];

  function dfs(node: string): void {
    if (visited.has(node)) return;
    if (visiting.has(node)) {
      const idx = stack.indexOf(node);
      if (idx >= 0) cycles.push([...stack.slice(idx), node]);
      return;
    }
    visiting.add(node);
    stack.push(node);
    for (const next of edges.get(node) ?? []) {
      dfs(next);
    }
    stack.pop();
    visiting.delete(node);
    visited.add(node);
  }

  for (const id of edges.keys()) dfs(id);
  return cycles;
}

function validateTable(
  table: TableIR,
  tableIds: ReadonlySet<string>,
  out: SchemaDiagnostic[],
): void {
  const path = `tables.${table.id}`;

  const idErr = identifierError('tableId', table.id);
  if (idErr) out.push(diag('INVALID_TABLE_ID', `${path}.id`, idErr));
  const nameErr = identifierError('name', table.name);
  if (nameErr) out.push(diag('INVALID_TABLE_NAME', `${path}.name`, nameErr));
  if (isReserved(table.name) || isReserved(table.id)) {
    out.push(diag('RESERVED_IDENTIFIER', path, 'table uses reserved _platform_ prefix'));
  }

  if (table.fields.length === 0) {
    out.push(diag('EMPTY_TABLE', path, 'table must have at least one field'));
  }
  if (table.fields.length > MAX_FIELDS_PER_TABLE) {
    out.push(diag('TOO_MANY_FIELDS', path, `exceeds ${MAX_FIELDS_PER_TABLE} fields`));
  }
  if (table.indexes.length > MAX_INDEXES_PER_TABLE) {
    out.push(diag('TOO_MANY_INDEXES', path, `exceeds ${MAX_INDEXES_PER_TABLE} indexes`));
  }
  if (table.checks.length > MAX_CHECKS_PER_TABLE) {
    out.push(diag('TOO_MANY_CHECKS', path, `exceeds ${MAX_CHECKS_PER_TABLE} checks`));
  }

  const fieldIds = new Set<string>();
  const fieldNames = new Set<string>();
  const fieldsById = new Map<string, FieldIR>();
  for (const f of table.fields) {
    if (fieldIds.has(f.id)) {
      out.push(diag('DUPLICATE_FIELD_ID', path, `duplicate field id "${f.id}"`));
    }
    fieldIds.add(f.id);
    fieldsById.set(f.id, f);
    if (fieldNames.has(f.name)) {
      out.push(diag('DUPLICATE_FIELD_NAME', path, `duplicate field name "${f.name}"`));
    }
    fieldNames.add(f.name);
    validateField(f, path, tableIds, out);
  }

  const pkPath = `${path}.primaryKey`;
  if (!Array.isArray(table.primaryKey) || table.primaryKey.length === 0) {
    out.push(diag('EMPTY_PRIMARY_KEY', pkPath, 'primaryKey must be a non-empty list of field ids'));
  } else {
    const seenPk = new Set<string>();
    for (const fid of table.primaryKey) {
      if (seenPk.has(fid)) {
        out.push(
          diag('DUPLICATE_PRIMARY_KEY_FIELD', pkPath, `duplicate primaryKey field "${fid}"`),
        );
      }
      seenPk.add(fid);
      const field = fieldsById.get(fid);
      if (!field) {
        out.push(
          diag('PRIMARY_KEY_UNKNOWN_FIELD', pkPath, `primaryKey references unknown field "${fid}"`),
        );
        continue;
      }
      if (field.nullable) {
        out.push(
          diag('PRIMARY_KEY_NULLABLE', pkPath, `primaryKey field "${fid}" must not be nullable`),
        );
      }
      if (!PRIMARY_KEY_TYPES.has(field.type.kind)) {
        out.push(
          diag(
            'PRIMARY_KEY_INVALID_TYPE',
            pkPath,
            `primaryKey field "${fid}" has type ${field.type.kind} (not allowed)`,
          ),
        );
      }
    }
  }

  const indexIds = new Set<string>();
  const indexNames = new Set<string>();
  for (const idx of table.indexes) {
    const ip = `${path}.indexes.${idx.id}`;
    if (indexIds.has(idx.id)) out.push(diag('DUPLICATE_INDEX_ID', ip, `duplicate index id`));
    indexIds.add(idx.id);
    if (indexNames.has(idx.name)) {
      out.push(diag('DUPLICATE_INDEX_NAME', ip, `duplicate index name "${idx.name}"`));
    }
    indexNames.add(idx.name);

    const idE = identifierError('indexId', idx.id);
    if (idE) out.push(diag('INVALID_INDEX_ID', `${ip}.id`, idE));
    const nE = identifierError('name', idx.name);
    if (nE) out.push(diag('INVALID_INDEX_NAME', `${ip}.name`, nE));

    if (idx.fieldIds.length === 0 || idx.fieldIds.length > MAX_INDEX_COLUMNS) {
      out.push(
        diag('INVALID_INDEX_COLUMNS', ip, `index must have 1..${MAX_INDEX_COLUMNS} columns`),
      );
    }
    for (const fid of idx.fieldIds) {
      if (!fieldIds.has(fid)) {
        out.push(diag('INDEX_UNKNOWN_FIELD', ip, `index references unknown field "${fid}"`));
      }
    }
  }

  const checkIds = new Set<string>();
  for (const chk of table.checks) {
    const cp = `${path}.checks.${chk.id}`;
    if (checkIds.has(chk.id)) out.push(diag('DUPLICATE_CHECK_ID', cp, 'duplicate check id'));
    checkIds.add(chk.id);
    const idE = identifierError('checkId', chk.id);
    if (idE) out.push(diag('INVALID_CHECK_ID', `${cp}.id`, idE));
    const counter = { nodes: 0 };
    walkConstraint(chk.constraint, `${cp}.constraint`, fieldIds, 0, counter, out);
  }
}

/**
 * Validate canonical SchemaIR. Collects ALL diagnostics (does not stop at first error).
 * Warnings (e.g. RISKY_CASCADE, REFERENCE_CYCLE) do not set ok=false by themselves —
 * only severity=error diagnostics do.
 */
export function validateSchemaIR(ir: SchemaIR): ValidationResult {
  const diagnostics: SchemaDiagnostic[] = [];

  const structural = schemaIrSchema.safeParse(ir);
  if (!structural.success) {
    for (const issue of structural.error.issues) {
      diagnostics.push(
        diag(
          'IR_SHAPE_INVALID',
          issue.path.length > 0 ? issue.path.join('.') : 'schema',
          issue.message,
        ),
      );
    }
    // Continue with best-effort semantic checks on the raw object when possible.
  }

  if (!ir || typeof ir !== 'object') {
    return { ok: false, diagnostics };
  }

  if (typeof ir.id === 'string') {
    const sid = SchemaId.safeParse(ir.id);
    if (!sid.success) {
      diagnostics.push(
        diag('INVALID_SCHEMA_ID', 'id', 'schema id must be a lowercase dotted slug'),
      );
    }
  }

  if (typeof ir.version === 'string' && !isValidVersion(ir.version)) {
    diagnostics.push(diag('INVALID_VERSION', 'version', 'schema version must be valid npm semver'));
  }

  if (!Array.isArray(ir.tables) || ir.tables.length === 0) {
    diagnostics.push(diag('NO_TABLES', 'tables', 'schema must have at least one table'));
    return { ok: false, diagnostics };
  }

  if (ir.tables.length > MAX_TABLES) {
    diagnostics.push(diag('TOO_MANY_TABLES', 'tables', `exceeds ${MAX_TABLES} tables`));
  }

  const tableIds = new Set<string>();
  const tableNames = new Set<string>();
  for (const t of ir.tables) {
    if (tableIds.has(t.id)) {
      diagnostics.push(diag('DUPLICATE_TABLE_ID', `tables.${t.id}`, `duplicate table id`));
    }
    tableIds.add(t.id);
    if (tableNames.has(t.name)) {
      diagnostics.push(
        diag('DUPLICATE_TABLE_NAME', `tables.${t.id}`, `duplicate table name "${t.name}"`),
      );
    }
    tableNames.add(t.name);
  }

  for (const t of ir.tables) {
    validateTable(t, tableIds, diagnostics);
  }

  const cycles = findReferenceCycles(ir.tables);
  for (const cycle of cycles) {
    diagnostics.push(
      diag(
        'REFERENCE_CYCLE',
        'tables',
        `same-db reference cycle: ${cycle.join(' -> ')}`,
        'warning',
      ),
    );
  }

  // Ordering check: tables/fields/indexes/checks should be sorted by id (canonical form).
  for (let i = 1; i < ir.tables.length; i++) {
    if (ir.tables[i]!.id < ir.tables[i - 1]!.id) {
      diagnostics.push(diag('NOT_CANONICAL_ORDER', 'tables', 'tables must be sorted by stable id'));
      break;
    }
  }
  for (const t of ir.tables) {
    for (let i = 1; i < t.fields.length; i++) {
      if (t.fields[i]!.id < t.fields[i - 1]!.id) {
        diagnostics.push(
          diag(
            'NOT_CANONICAL_ORDER',
            `tables.${t.id}.fields`,
            'fields must be sorted by stable id',
          ),
        );
        break;
      }
    }
  }

  const ok = !diagnostics.some((d) => d.severity === 'error');
  return { ok, diagnostics };
}
