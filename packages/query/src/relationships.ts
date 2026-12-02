import { PlatformError } from '@meitheal/contracts';
import type { Include } from './include.js';
import type { FieldId, ReferenceId, TableId } from './ids.js';
import { MAX_INCLUDE_DEPTH, MAX_INCLUDE_ROWS_PER_PARENT } from './limits.js';
import { getField, getTable, type ReferenceView, type SchemaView } from './schema-view.js';

export type { ReferenceView };

export type RelationshipDirection = 'belongs-to' | 'has-many';

/**
 * Resolved include edge. The `reference` AST id is always the FK field's stable id:
 * - belongs-to: the FK lives on `sourceTableId`
 * - has-many: the FK lives on `fkOwnerTableId` (another table) pointing at `sourceTableId`
 */
export type ResolvedRelationship = {
  readonly reference: ReferenceId;
  readonly direction: RelationshipDirection;
  readonly sourceTableId: TableId;
  readonly targetTableId: TableId;
  readonly fkFieldId: FieldId;
  readonly fkOwnerTableId: TableId;
  readonly kind: ReferenceView['kind'];
  readonly targetSchemaId?: string;
  readonly onDelete: 'restrict' | 'set-null' | 'cascade';
};

function asTableId(id: string): TableId {
  return id as TableId;
}

function asFieldId(id: string): FieldId {
  return id as FieldId;
}

function asReferenceId(id: string): ReferenceId {
  return id as ReferenceId;
}

/**
 * Resolve an include `reference` against the source table using schema-view refs.
 * Belongs-to: source owns the FK field. Has-many: some other table owns that FK field
 * targeting the source table's primary key.
 */
export function resolveRelationship(
  view: SchemaView,
  sourceTableId: TableId,
  reference: ReferenceId,
): ResolvedRelationship {
  const source = getTable(view, sourceTableId);
  if (!source) {
    throw new PlatformError('VALIDATION_FAILED', `unknown table "${sourceTableId}"`);
  }

  const own = getField(view, sourceTableId, reference as unknown as FieldId);
  if (own?.references) {
    const ref = own.references;
    if (ref.kind === 'platform-user') {
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        'platform-user references cannot be included via relationship queries',
        { details: { capability: 'include.platform-user', reference } },
      );
    }
    if (ref.kind === 'cross-db') {
      return {
        reference,
        direction: 'belongs-to',
        sourceTableId,
        targetTableId: ref.tableId,
        fkFieldId: asFieldId(reference),
        fkOwnerTableId: sourceTableId,
        kind: 'cross-db',
        targetSchemaId: ref.schemaId,
        onDelete: ref.onDelete,
      };
    }
    return {
      reference,
      direction: 'belongs-to',
      sourceTableId,
      targetTableId: ref.tableId,
      fkFieldId: asFieldId(reference),
      fkOwnerTableId: sourceTableId,
      kind: 'same-db',
      onDelete: ref.onDelete,
    };
  }

  // Inverse: has-many — find another table that owns this FK field id pointing here.
  for (const [tableId, table] of Object.entries(view.tables)) {
    if (tableId === sourceTableId) continue;
    const field = table.fields[reference];
    const ref = field?.references;
    if (!ref) continue;
    if (ref.kind === 'same-db' && ref.tableId === sourceTableId) {
      return {
        reference: asReferenceId(reference),
        direction: 'has-many',
        sourceTableId,
        targetTableId: asTableId(tableId),
        fkFieldId: asFieldId(reference),
        fkOwnerTableId: asTableId(tableId),
        kind: 'same-db',
        onDelete: ref.onDelete,
      };
    }
    if (ref.kind === 'cross-db' && ref.tableId === sourceTableId) {
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        'cross-database has-many includes are not supported; resolve from the FK-owning side',
        { details: { capability: 'include.cross-db-has-many', reference } },
      );
    }
  }

  throw new PlatformError(
    'VALIDATION_FAILED',
    `unknown relationship reference "${reference}" on table "${sourceTableId}"`,
    { details: { reference, table: sourceTableId } },
  );
}

export type PlannedInclude = {
  readonly include: Include;
  readonly edge: ResolvedRelationship;
  readonly depth: number;
  readonly path: readonly ReferenceId[];
};

/**
 * Walk an include tree, resolve every edge, reject cycles and depth > MAX_INCLUDE_DEPTH.
 * Does not authorize — that is the gateway's job per hop.
 */
export function planIncludes(
  view: SchemaView,
  sourceTableId: TableId,
  includes: readonly Include[] | undefined,
  depth = 1,
  path: readonly ReferenceId[] = [],
): PlannedInclude[] {
  if (includes === undefined || includes.length === 0) return [];
  if (depth > MAX_INCLUDE_DEPTH) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `include depth ${depth} exceeds max ${MAX_INCLUDE_DEPTH}`,
    );
  }
  const out: PlannedInclude[] = [];
  for (const include of includes) {
    if (path.includes(include.reference)) {
      throw new PlatformError(
        'VALIDATION_FAILED',
        `include cycle detected at reference "${include.reference}"`,
        { details: { path: [...path, include.reference] } },
      );
    }
    const edge = resolveRelationship(view, sourceTableId, include.reference);
    if (edge.kind === 'cross-db' && include.filter !== undefined) {
      // Filtering the *root* by a cross-db related field is federated; include.filter on the
      // target hop is fine (applied in the target DB). Detect federated root filters elsewhere.
      void include.filter;
    }
    if (edge.direction === 'has-many' && edge.kind === 'same-db') {
      const lim = include.limit ?? MAX_INCLUDE_ROWS_PER_PARENT;
      if (lim > MAX_INCLUDE_ROWS_PER_PARENT) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          `include limit ${lim} exceeds max ${MAX_INCLUDE_ROWS_PER_PARENT}`,
        );
      }
    }
    const nextPath = [...path, include.reference] as ReferenceId[];
    out.push({ include, edge, depth, path: nextPath });
    if (include.include && include.include.length > 0) {
      out.push(...planIncludes(view, edge.targetTableId, include.include, depth + 1, nextPath));
    }
  }
  return out;
}

/**
 * True when a filter (or include-driven rewrite) would require joining across logical databases.
 * Root filters only name fields on the root table today; this guards future path filters and
 * explicit federated attempts surfaced by the gateway.
 */
export function rejectFederatedFilter(message: string): never {
  throw new PlatformError('CAPABILITY_UNAVAILABLE', message, {
    details: { capability: 'federatedFilter' },
  });
}

/** Strip includes so the root query can be compiled/executed without relationship hops. */
export function stripIncludes<T extends { include?: Include[] | undefined }>(query: T): T {
  if (query.include === undefined) return query;
  const { include: _removed, ...rest } = query;
  return rest as T;
}
