import type {
  CheckConstraint,
  DatabaseDeployment,
  DatabaseInventoryItem,
  DefaultValue,
  FieldReference,
  FieldType,
  SchemaChange,
  SchemaChangeClassification,
} from './api';

export function formatFieldType(type: FieldType): string {
  switch (type.kind) {
    case 'decimal':
      return `decimal(${type.precision},${type.scale})`;
    case 'enum':
      return `enum(${type.values.join(', ')})`;
    default:
      return type.kind;
  }
}

export function formatReference(ref: FieldReference | undefined): string {
  if (ref === undefined) return '—';
  switch (ref.kind) {
    case 'same-db':
      return `same-db → ${ref.tableId} (onDelete ${ref.onDelete})`;
    case 'cross-db':
      return `cross-db → ${ref.schemaId}/${ref.tableId} (onDelete ${ref.onDelete})`;
    case 'platform-user':
      return `platform-user (onDelete ${ref.onDelete})`;
  }
}

export function formatDefault(def: DefaultValue | undefined): string {
  if (def === undefined) return '—';
  if (def.kind === 'generated') return `generated:${def.value}`;
  if (typeof def.value === 'string') return JSON.stringify(def.value);
  return String(def.value);
}

export function summarizeCheck(constraint: CheckConstraint): string {
  switch (constraint.kind) {
    case 'comparison':
      return `${constraint.fieldId} ${constraint.op} ${JSON.stringify(constraint.value)}`;
    case 'in-set':
      return `${constraint.fieldId} in (${constraint.values.map((v) => JSON.stringify(v)).join(', ')})`;
    case 'not-null':
      return `${constraint.fieldId} not null`;
    case 'length': {
      const parts: string[] = [];
      if (constraint.min !== undefined) parts.push(`min ${constraint.min}`);
      if (constraint.max !== undefined) parts.push(`max ${constraint.max}`);
      return `${constraint.fieldId} length(${parts.join(', ') || '…'})`;
    }
    case 'and':
      return `all(${constraint.children.map(summarizeCheck).join('; ')})`;
    case 'or':
      return `any(${constraint.children.map(summarizeCheck).join('; ')})`;
    case 'not':
      return `not(${summarizeCheck(constraint.child)})`;
  }
}

export interface GroupedDiffChanges {
  safe: SchemaChange[];
  needsMapping: SchemaChange[];
  breaking: SchemaChange[];
}

export function groupDiffChanges(changes: readonly SchemaChange[]): GroupedDiffChanges {
  const safe: SchemaChange[] = [];
  const needsMapping: SchemaChange[] = [];
  const breaking: SchemaChange[] = [];
  for (const change of changes) {
    if (change.classification === 'safe') safe.push(change);
    else if (change.classification === 'needs-mapping') needsMapping.push(change);
    else breaking.push(change);
  }
  return { safe, needsMapping, breaking };
}

export function classificationLabel(c: SchemaChangeClassification): string {
  if (c === 'needs-mapping') return 'needs mapping';
  return c;
}

/** Badge variant mapping for Astryx Badge. */
export function classificationBadgeVariant(
  c: SchemaChangeClassification,
): 'success' | 'warning' | 'error' {
  if (c === 'safe') return 'success';
  if (c === 'needs-mapping') return 'warning';
  return 'error';
}

export interface SchemaBinding {
  database: string;
  version: string;
  generation: number;
  deployedAt: string;
  deploymentId: string;
}

/** Which databases currently run each version of a schema (from inventory deployments). */
export function deriveBindings(
  databases: readonly DatabaseInventoryItem[],
  schemaId: string,
): SchemaBinding[] {
  const out: SchemaBinding[] = [];
  for (const db of databases) {
    for (const dep of db.deployments) {
      if (dep.schemaId === schemaId) {
        out.push({
          database: db.alias,
          version: dep.version,
          generation: dep.generation,
          deployedAt: dep.deployedAt,
          deploymentId: dep.id,
        });
      }
    }
  }
  out.sort((a, b) => {
    const byDb = a.database.localeCompare(b.database);
    if (byDb !== 0) return byDb;
    return a.version.localeCompare(b.version);
  });
  return out;
}

export function findDeployment(
  databases: readonly DatabaseInventoryItem[],
  alias: string,
  schemaId: string,
  version: string,
): DatabaseDeployment | undefined {
  const db = databases.find((d) => d.alias === alias);
  return db?.deployments.find((d) => d.schemaId === schemaId && d.version === version);
}
