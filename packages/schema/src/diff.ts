import type {
  DefaultValueIR,
  FieldIR,
  FieldTypeIR,
  IndexIR,
  ReferenceIR,
  SchemaIR,
  TableIR,
} from './ir-types.js';

export type ChangeClassification = 'safe' | 'needs-mapping' | 'breaking';

export type SemverBump = 'none' | 'patch' | 'minor' | 'major';

export interface SchemaChange {
  readonly code: string;
  readonly classification: ChangeClassification;
  readonly path: string;
  readonly preview: string;
  readonly previous?: unknown;
  readonly next?: unknown;
}

export interface SchemaDiff {
  readonly changes: readonly SchemaChange[];
  /** Highest semver bump required by the changes (npm semantics for schema consumers). */
  readonly suggestedBump: SemverBump;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function change(
  code: string,
  classification: ChangeClassification,
  path: string,
  preview: string,
  previous?: unknown,
  next?: unknown,
): SchemaChange {
  return {
    code,
    classification,
    path,
    preview,
    ...(previous !== undefined ? { previous } : {}),
    ...(next !== undefined ? { next } : {}),
  };
}

function typeKey(t: FieldTypeIR): string {
  if (t.kind === 'decimal') return `decimal:${t.precision},${t.scale}`;
  if (t.kind === 'enum') return `enum:${t.values.join('\0')}`;
  return t.kind;
}

function defaultsEqual(a: DefaultValueIR | undefined, b: DefaultValueIR | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  if (a.kind !== b.kind) return false;
  return a.value === b.value;
}

function refsEqual(a: ReferenceIR | undefined, b: ReferenceIR | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  if (a.kind !== b.kind || a.onDelete !== b.onDelete) return false;
  if (a.kind === 'same-db' && b.kind === 'same-db') return a.tableId === b.tableId;
  if (a.kind === 'cross-db' && b.kind === 'cross-db') {
    return a.schemaId === b.schemaId && a.tableId === b.tableId;
  }
  if (a.kind === 'platform-user' && b.kind === 'platform-user') return true;
  return false;
}

function indexesEqual(a: IndexIR, b: IndexIR): boolean {
  return (
    a.name === b.name &&
    a.unique === b.unique &&
    a.fieldIds.length === b.fieldIds.length &&
    a.fieldIds.every((id, i) => id === b.fieldIds[i])
  );
}

/**
 * Classify a type transition.
 * - identical → null (no change)
 * - lossless-provable widenings that still need consumer awareness → needs-mapping
 * - same kind compatible widen → needs-mapping or safe depending on case
 * - otherwise → breaking
 */
function classifyTypeChange(
  prev: FieldTypeIR,
  next: FieldTypeIR,
  path: string,
): SchemaChange | undefined {
  if (typeKey(prev) === typeKey(next)) return undefined;

  // Enum widen (add values only, same relative order of shared values)
  if (prev.kind === 'enum' && next.kind === 'enum') {
    const prevSet = new Set(prev.values);
    const nextSet = new Set(next.values);
    const removed = prev.values.filter((v) => !nextSet.has(v));
    const added = next.values.filter((v) => !prevSet.has(v));
    // Shared values must keep relative order
    const sharedPrev = prev.values.filter((v) => nextSet.has(v));
    const sharedNext = next.values.filter((v) => prevSet.has(v));
    const orderOk = sharedPrev.every((v, i) => v === sharedNext[i]);

    if (removed.length === 0 && added.length > 0 && orderOk) {
      return change(
        'ENUM_WIDEN',
        'safe',
        path,
        `widen enum: add ${added.map((v) => JSON.stringify(v)).join(', ')}`,
        prev,
        next,
      );
    }
    if (removed.length > 0 || !orderOk) {
      return change(
        'ENUM_CHANGE',
        'needs-mapping',
        path,
        removed.length > 0
          ? `enum value removal/rename requires mapping`
          : `enum value reorder requires mapping`,
        prev,
        next,
      );
    }
  }

  // Decimal scale/precision changes
  if (prev.kind === 'decimal' && next.kind === 'decimal') {
    if (next.precision >= prev.precision && next.scale >= prev.scale) {
      return change(
        'DECIMAL_WIDEN',
        'needs-mapping',
        path,
        `decimal widened ${prev.precision},${prev.scale} → ${next.precision},${next.scale}`,
        prev,
        next,
      );
    }
    return change(
      'DECIMAL_NARROW',
      'breaking',
      path,
      `decimal narrowed ${prev.precision},${prev.scale} → ${next.precision},${next.scale}`,
      prev,
      next,
    );
  }

  // integer → bigint is lossless-provable
  if (prev.kind === 'integer' && next.kind === 'bigint') {
    return change(
      'TYPE_LOSSLESS',
      'needs-mapping',
      path,
      `type change integer → bigint (lossless-provable; needs mapping)`,
      prev,
      next,
    );
  }

  // text ← uuid is not automatic
  return change(
    'TYPE_CHANGE',
    'breaking',
    path,
    `type change ${prev.kind} → ${next.kind} is breaking/lossy`,
    prev,
    next,
  );
}

function diffFields(
  tableId: string,
  prevFields: readonly FieldIR[],
  nextFields: readonly FieldIR[],
): SchemaChange[] {
  const changes: SchemaChange[] = [];
  const prevMap = new Map(prevFields.map((f) => [f.id, f]));
  const nextMap = new Map(nextFields.map((f) => [f.id, f]));
  const ids = [...new Set([...prevMap.keys(), ...nextMap.keys()])].sort(cmpStr);

  for (const id of ids) {
    const path = `tables.${tableId}.fields.${id}`;
    const p = prevMap.get(id);
    const n = nextMap.get(id);

    if (p && !n) {
      changes.push(
        change('DROP_FIELD', 'breaking', path, `drop field "${p.name}" (${id})`, p, undefined),
      );
      continue;
    }
    if (!p && n) {
      if (n.nullable || n.default !== undefined) {
        changes.push(
          change(
            'ADD_FIELD',
            'safe',
            path,
            `add ${n.nullable ? 'nullable ' : ''}field "${n.name}" (${id})`,
            undefined,
            n,
          ),
        );
      } else {
        changes.push(
          change(
            'ADD_FIELD_REQUIRED',
            'needs-mapping',
            path,
            `add required field "${n.name}" (${id}) without default — needs backfill mapping`,
            undefined,
            n,
          ),
        );
      }
      continue;
    }
    if (!p || !n) continue;

    if (p.name !== n.name) {
      changes.push(
        change(
          'RENAME_FIELD',
          'safe',
          path,
          `rename field "${p.name}" → "${n.name}" (stable id ${id})`,
          p.name,
          n.name,
        ),
      );
    }

    const typeChange = classifyTypeChange(p.type, n.type, `${path}.type`);
    if (typeChange) changes.push(typeChange);

    if (p.nullable && !n.nullable) {
      changes.push(
        change(
          'NULLABILITY_TIGHTEN',
          'needs-mapping',
          path,
          `nullability tightened on "${n.name}"`,
          true,
          false,
        ),
      );
    } else if (!p.nullable && n.nullable) {
      changes.push(
        change(
          'NULLABILITY_WIDEN',
          'safe',
          path,
          `nullability widened on "${n.name}"`,
          false,
          true,
        ),
      );
    }

    if (!p.unique && n.unique) {
      changes.push(
        change(
          'ADD_UNIQUENESS',
          'breaking',
          path,
          `uniqueness added on "${n.name}" (may fail over existing data)`,
          false,
          true,
        ),
      );
    } else if (p.unique && !n.unique) {
      changes.push(
        change('DROP_UNIQUENESS', 'safe', path, `uniqueness removed on "${n.name}"`, true, false),
      );
    }

    if (!defaultsEqual(p.default, n.default)) {
      if (p.default === undefined && n.default !== undefined) {
        changes.push(
          change('ADD_DEFAULT', 'safe', path, `add default on "${n.name}"`, undefined, n.default),
        );
      } else {
        changes.push(
          change(
            'CHANGE_DEFAULT',
            'needs-mapping',
            path,
            `default change on "${n.name}" affects semantics`,
            p.default,
            n.default,
          ),
        );
      }
    }

    if (!refsEqual(p.references, n.references)) {
      changes.push(
        change(
          'CHANGE_REFERENCE',
          'needs-mapping',
          path,
          `reference change on "${n.name}"`,
          p.references,
          n.references,
        ),
      );
    }
  }

  return changes;
}

function diffIndexes(
  tableId: string,
  prev: readonly IndexIR[],
  next: readonly IndexIR[],
): SchemaChange[] {
  const changes: SchemaChange[] = [];
  const prevMap = new Map(prev.map((i) => [i.id, i]));
  const nextMap = new Map(next.map((i) => [i.id, i]));
  const ids = [...new Set([...prevMap.keys(), ...nextMap.keys()])].sort(cmpStr);

  for (const id of ids) {
    const path = `tables.${tableId}.indexes.${id}`;
    const p = prevMap.get(id);
    const n = nextMap.get(id);
    if (p && !n) {
      changes.push(change('DROP_INDEX', 'safe', path, `drop index "${p.name}"`, p, undefined));
      continue;
    }
    if (!p && n) {
      changes.push(
        change(
          n.unique ? 'ADD_UNIQUE_INDEX' : 'ADD_INDEX',
          n.unique ? 'breaking' : 'safe',
          path,
          n.unique
            ? `add unique index "${n.name}" (may fail over existing data)`
            : `add index "${n.name}"`,
          undefined,
          n,
        ),
      );
      continue;
    }
    if (p && n && !indexesEqual(p, n)) {
      if (p.name !== n.name && p.unique === n.unique && p.fieldIds.join() === n.fieldIds.join()) {
        changes.push(
          change(
            'RENAME_INDEX',
            'safe',
            path,
            `rename index "${p.name}" → "${n.name}"`,
            p.name,
            n.name,
          ),
        );
      } else if (!p.unique && n.unique) {
        changes.push(
          change('INDEX_ADD_UNIQUE', 'breaking', path, `index "${n.name}" gained uniqueness`, p, n),
        );
      } else {
        changes.push(
          change(
            'CHANGE_INDEX',
            'needs-mapping',
            path,
            `index "${n.name}" definition changed`,
            p,
            n,
          ),
        );
      }
    }
  }
  return changes;
}

function primaryKeysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function diffTables(prev: TableIR, next: TableIR): SchemaChange[] {
  const changes: SchemaChange[] = [];
  const path = `tables.${prev.id}`;

  if (prev.name !== next.name) {
    changes.push(
      change(
        'RENAME_TABLE',
        'safe',
        path,
        `rename table "${prev.name}" → "${next.name}" (stable id ${prev.id})`,
        prev.name,
        next.name,
      ),
    );
  }

  if (!primaryKeysEqual(prev.primaryKey, next.primaryKey)) {
    changes.push(
      change(
        'CHANGE_PRIMARY_KEY',
        'breaking',
        `${path}.primaryKey`,
        `primary key changed [${prev.primaryKey.join(', ')}] → [${next.primaryKey.join(', ')}]`,
        prev.primaryKey,
        next.primaryKey,
      ),
    );
  }

  changes.push(...diffFields(prev.id, prev.fields, next.fields));
  changes.push(...diffIndexes(prev.id, prev.indexes, next.indexes));

  // Checks: treat add as safe, drop/change as needs-mapping
  const prevChecks = new Map(prev.checks.map((c) => [c.id, c]));
  const nextChecks = new Map(next.checks.map((c) => [c.id, c]));
  const checkIds = [...new Set([...prevChecks.keys(), ...nextChecks.keys()])].sort(cmpStr);
  for (const id of checkIds) {
    const cp = `${path}.checks.${id}`;
    const p = prevChecks.get(id);
    const n = nextChecks.get(id);
    if (p && !n) {
      changes.push(
        change('DROP_CHECK', 'needs-mapping', cp, `drop check "${p.name}"`, p, undefined),
      );
    } else if (!p && n) {
      changes.push(change('ADD_CHECK', 'safe', cp, `add check "${n.name}"`, undefined, n));
    } else if (p && n && JSON.stringify(p.constraint) !== JSON.stringify(n.constraint)) {
      changes.push(change('CHANGE_CHECK', 'needs-mapping', cp, `check "${n.name}" changed`, p, n));
    } else if (p && n && p.name !== n.name) {
      changes.push(
        change(
          'RENAME_CHECK',
          'safe',
          cp,
          `rename check "${p.name}" → "${n.name}"`,
          p.name,
          n.name,
        ),
      );
    }
  }

  return changes;
}

function suggestedBump(changes: readonly SchemaChange[]): SemverBump {
  if (changes.length === 0) return 'none';
  if (changes.some((c) => c.classification === 'breaking')) return 'major';
  if (changes.some((c) => c.classification === 'needs-mapping')) return 'major';
  const onlyRenames = changes.every(
    (c) =>
      c.code === 'RENAME_TABLE' ||
      c.code === 'RENAME_FIELD' ||
      c.code === 'RENAME_INDEX' ||
      c.code === 'RENAME_CHECK',
  );
  if (onlyRenames) return 'patch';
  return 'minor';
}

function sortChanges(changes: SchemaChange[]): SchemaChange[] {
  return [...changes].sort((a, b) => {
    const byPath = cmpStr(a.path, b.path);
    if (byPath !== 0) return byPath;
    return cmpStr(a.code, b.code);
  });
}

/**
 * Diff two SchemaIR documents keyed by stable IDs.
 * Renames (same id, different name) are detected as renames — never drop+add.
 * Result ordering is deterministic (path, then code).
 */
export function diffSchemas(prevIR: SchemaIR, nextIR: SchemaIR): SchemaDiff {
  const changes: SchemaChange[] = [];

  if (prevIR.id !== nextIR.id) {
    changes.push(
      change(
        'SCHEMA_ID_CHANGE',
        'breaking',
        'id',
        `schema id changed "${prevIR.id}" → "${nextIR.id}"`,
        prevIR.id,
        nextIR.id,
      ),
    );
  }

  const prevTables = new Map(prevIR.tables.map((t) => [t.id, t]));
  const nextTables = new Map(nextIR.tables.map((t) => [t.id, t]));
  const tableIds = [...new Set([...prevTables.keys(), ...nextTables.keys()])].sort(cmpStr);

  for (const id of tableIds) {
    const p = prevTables.get(id);
    const n = nextTables.get(id);
    if (p && !n) {
      changes.push(
        change(
          'DROP_TABLE',
          'breaking',
          `tables.${id}`,
          `drop table "${p.name}" (${id})`,
          p,
          undefined,
        ),
      );
      continue;
    }
    if (!p && n) {
      changes.push(
        change('ADD_TABLE', 'safe', `tables.${id}`, `add table "${n.name}" (${id})`, undefined, n),
      );
      continue;
    }
    if (p && n) changes.push(...diffTables(p, n));
  }

  const sorted = sortChanges(changes);
  return { changes: sorted, suggestedBump: suggestedBump(sorted) };
}
