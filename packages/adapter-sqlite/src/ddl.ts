import { PlatformError } from '@meitheal/contracts';
import type {
  CheckConstraintIR,
  DefaultValueIR,
  FieldIR,
  OnDeleteAction,
  SchemaIR,
  TableIR,
} from '@meitheal/schema';
import { MAX_CONSTRAINT_DEPTH } from '@meitheal/schema';
import { derivePhysicalSchema } from './physical-derive.js';
import { REVISION_COLUMN, type PhysicalSchema, type PhysicalTable } from './physical.js';
import { quoteIdentifier } from './sql-guard.js';
import { escapeSqlLiteral } from './sql-literals.js';
import { columnConstraintFragments, sqliteColumnType } from './value-codecs.js';

const ON_DELETE_SQL: Record<OnDeleteAction, string> = {
  restrict: 'RESTRICT',
  'set-null': 'SET NULL',
  cascade: 'CASCADE',
};

function defaultClause(def: DefaultValueIR | undefined): string | undefined {
  if (def === undefined) return undefined;
  if (def.kind === 'generated') {
    // Generated uuid/now defaults are applied by the trusted data gateway, not SQLite.
    return undefined;
  }
  return `DEFAULT ${escapeSqlLiteral(def.value)}`;
}

function compileCheckExpr(
  node: CheckConstraintIR,
  depth: number,
  fieldColumn: (fieldId: string) => string,
): string {
  if (depth > MAX_CONSTRAINT_DEPTH) {
    throw new PlatformError('VALIDATION_FAILED', 'check constraint exceeds max depth');
  }
  switch (node.kind) {
    case 'comparison': {
      const col = fieldColumn(node.fieldId);
      const op =
        node.op === 'eq'
          ? '='
          : node.op === 'neq'
            ? '<>'
            : node.op === 'lt'
              ? '<'
              : node.op === 'lte'
                ? '<='
                : node.op === 'gt'
                  ? '>'
                  : '>=';
      return `(${col} ${op} ${escapeSqlLiteral(node.value)})`;
    }
    case 'in-set': {
      const col = fieldColumn(node.fieldId);
      const vals = node.values.map((v) => escapeSqlLiteral(v)).join(', ');
      return `(${col} IN (${vals}))`;
    }
    case 'not-null':
      return `(${fieldColumn(node.fieldId)} IS NOT NULL)`;
    case 'length': {
      const col = fieldColumn(node.fieldId);
      const parts: string[] = [];
      if (node.min !== undefined) parts.push(`length(${col}) >= ${escapeSqlLiteral(node.min)}`);
      if (node.max !== undefined) parts.push(`length(${col}) <= ${escapeSqlLiteral(node.max)}`);
      if (parts.length === 0) {
        throw new PlatformError('VALIDATION_FAILED', 'length check needs min and/or max');
      }
      return `(${parts.join(' AND ')})`;
    }
    case 'and':
      return `(${node.children.map((c) => compileCheckExpr(c, depth + 1, fieldColumn)).join(' AND ')})`;
    case 'or':
      return `(${node.children.map((c) => compileCheckExpr(c, depth + 1, fieldColumn)).join(' OR ')})`;
    case 'not':
      return `(NOT ${compileCheckExpr(node.child, depth + 1, fieldColumn)})`;
    default: {
      const _exhaustive: never = node;
      return _exhaustive;
    }
  }
}

function columnDefinition(field: FieldIR, physical: PhysicalTable): string {
  const pf = physical.fields[field.id];
  if (!pf) {
    throw new PlatformError('INTERNAL', `missing physical field ${field.id}`);
  }
  const quoted = quoteIdentifier(pf.column);
  const parts: string[] = [quoted, sqliteColumnType(pf.type)];
  parts.push(...columnConstraintFragments(pf.type, quoted));
  if (field.unique) {
    parts.push('UNIQUE');
  }
  const def = defaultClause(field.default);
  if (def !== undefined) parts.push(def);
  return parts.join(' ');
}

function foreignKeyClause(
  field: FieldIR,
  generation: number,
  tablesById: ReadonlyMap<string, TableIR>,
): string | undefined {
  const ref = field.references;
  if (!ref || ref.kind !== 'same-db') {
    // cross-db and platform-user are logical only — keep the column, no SQL FK.
    return undefined;
  }
  const target = tablesById.get(ref.tableId);
  if (!target) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `same-db FK target table "${ref.tableId}" not in schema`,
    );
  }
  if (target.primaryKey.length !== 1) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `same-db FK to "${ref.tableId}" requires a single-column primary key`,
    );
  }
  const targetPk = target.primaryKey[0]!;
  const childCol = quoteIdentifier(field.id);
  const parentTable = quoteIdentifier(`${ref.tableId}_g${generation}`);
  const parentCol = quoteIdentifier(targetPk);
  const onDelete = ON_DELETE_SQL[ref.onDelete];
  return `FOREIGN KEY (${childCol}) REFERENCES ${parentTable}(${parentCol}) ON DELETE ${onDelete}`;
}

function compileCreateTable(
  table: TableIR,
  physical: PhysicalTable,
  generation: number,
  tablesById: ReadonlyMap<string, TableIR>,
): string {
  const lines: string[] = [];
  for (const field of table.fields) {
    lines.push(`  ${columnDefinition(field, physical)}`);
  }
  lines.push(`  ${quoteIdentifier(REVISION_COLUMN)} INTEGER NOT NULL DEFAULT 1`);

  const pkCols = table.primaryKey.map((id) => quoteIdentifier(id)).join(', ');
  lines.push(`  PRIMARY KEY (${pkCols})`);

  for (const field of table.fields) {
    const fk = foreignKeyClause(field, generation, tablesById);
    if (fk) lines.push(`  ${fk}`);
  }

  for (const chk of table.checks) {
    const fieldColumn = (fieldId: string): string => {
      if (!table.fields.some((f) => f.id === fieldId)) {
        throw new PlatformError('VALIDATION_FAILED', `check references unknown field "${fieldId}"`);
      }
      return quoteIdentifier(fieldId);
    };
    const expr = compileCheckExpr(chk.constraint, 0, fieldColumn);
    const name = quoteIdentifier(chk.id);
    lines.push(`  CONSTRAINT ${name} CHECK ${expr}`);
  }

  const tableName = quoteIdentifier(physical.table);
  return `CREATE TABLE ${tableName} (\n${lines.join(',\n')}\n) STRICT`;
}

function compileCreateIndex(table: TableIR, physical: PhysicalTable, generation: number): string[] {
  const out: string[] = [];
  for (const idx of table.indexes) {
    const indexName = quoteIdentifier(`${idx.id}_g${generation}`);
    const tableName = quoteIdentifier(physical.table);
    const cols = idx.fieldIds.map((id) => quoteIdentifier(id)).join(', ');
    const unique = idx.unique ? 'UNIQUE ' : '';
    out.push(`CREATE ${unique}INDEX ${indexName} ON ${tableName} (${cols})`);
  }
  return out;
}

export interface CompiledDdl {
  readonly statements: readonly string[];
  readonly physical: PhysicalSchema;
  readonly generation: number;
}

/**
 * Compile SchemaIR + physical generation into an ordered list of safe DDL statements.
 * Only validated stable IDs (quoted) and escaped literals reach SQL — never raw manifest strings.
 */
export function compileSchemaDdl(ir: SchemaIR, generation: number): CompiledDdl {
  const physical = derivePhysicalSchema(ir, generation);
  const tablesById = new Map(ir.tables.map((t) => [t.id, t]));
  const statements: string[] = [];

  // Deterministic order: canonical table id order (IR already sorted).
  for (const table of ir.tables) {
    const pt = physical.tables[table.id];
    if (!pt) throw new PlatformError('INTERNAL', `missing physical table ${table.id}`);
    statements.push(compileCreateTable(table, pt, generation, tablesById));
  }
  for (const table of ir.tables) {
    const pt = physical.tables[table.id]!;
    statements.push(...compileCreateIndex(table, pt, generation));
  }

  return { statements, physical, generation };
}
