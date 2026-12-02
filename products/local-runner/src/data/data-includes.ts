/**
 * Gateway-side relationship orchestration (06.05).
 *
 * Same-db: batched IN lookups via attachIncludes, authorizing every hop.
 * Cross-db: separate gateway queries against the target logical database; dangling
 * refs reported as null + missing:true. Reads are not a cross-file snapshot.
 */

import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import type { Decision, Operation, RowPredicate } from '@meitheal/policy';
import {
  fieldIdSchema,
  planIncludes,
  resolveRelationship,
  stripIncludes,
  type FieldId,
  type Filter,
  type Include,
  type FindByIdQuery,
  type FindManyQuery,
  type Query,
  type ResolvedRelationship,
  type SchemaView,
  type WireLiteral,
} from '@meitheal/query';
import {
  attachIncludes,
  derivePhysicalSchema,
  getActiveDeployment,
  getSchemaVersion,
  listLogicalDatabases,
  resolveRefsInDatabase,
  schemaIrToSchemaView,
  type BusinessDatabaseManager,
  type ExecuteQueryContext,
  type ExecuteQueryResult,
  type NestedQueryRow,
  type PhysicalSchema,
  type QueryRow,
  type ResolveRefsEntry,
} from '@meitheal/adapter-sqlite';
import type { SchemaIR } from '@meitheal/schema';
import type { PolicyActor, PolicyService } from '../auth/policy-service.js';

function denied(): PlatformError {
  return new PlatformError('PERMISSION_DENIED', 'You do not have permission to do this');
}

type FieldSet = 'all' | readonly string[];

function ensureFieldAllowed(fields: FieldSet, fieldId: string): void {
  if (fields === 'all') return;
  if (!fields.includes(fieldId)) throw denied();
}

function ensureFieldsAllowed(fields: FieldSet, needed: readonly string[]): void {
  if (fields === 'all') return;
  const allowed = new Set(fields);
  if (needed.some((f) => !allowed.has(f))) throw denied();
}

function hopTargetFields(include: Include): FieldId[] {
  const out: FieldId[] = [];
  const seen = new Set<string>();
  const add = (f: FieldId): void => {
    if (seen.has(f)) return;
    seen.add(f);
    out.push(f);
  };
  if (include.select) for (const f of include.select) add(f);
  const walkFilter = (filter: Filter | undefined): void => {
    if (!filter) return;
    switch (filter.op) {
      case 'and':
      case 'or':
        for (const a of filter.args) walkFilter(a);
        return;
      case 'not':
        walkFilter(filter.arg);
        return;
      default:
        add(filter.field);
    }
  };
  walkFilter(include.filter);
  if (include.orderBy) for (const o of include.orderBy) add(o.field);
  return out;
}

/** Find the active logical DB alias that hosts `schemaId` (cross-db target lookup). */
export function findAliasForSchema(controlDb: DatabaseSync, schemaId: string): string | undefined {
  for (const logical of listLogicalDatabases(controlDb)) {
    if (logical.status !== 'active') continue;
    const dep = getActiveDeployment(controlDb, logical.alias, schemaId);
    if (dep) return logical.alias;
  }
  return undefined;
}

function expandSelectForIncludes<T extends FindByIdQuery | FindManyQuery>(
  physical: PhysicalSchema,
  tableId: string,
  query: T,
  schemaView: SchemaView,
  allowedFields: FieldSet,
): T {
  if (!query.include || query.include.length === 0) return query;
  const table = physical.tables[tableId];
  if (!table) return query;
  const need = new Set<string>(query.select ?? table.fieldOrder);
  if (query.select === undefined || query.select.length === 0) {
    for (const id of table.fieldOrder) {
      if (allowedFields === 'all' || allowedFields.includes(id)) need.add(id);
    }
  }
  // Belongs-to needs the FK column; has-many needs the source PK.
  for (const inc of query.include) {
    const edge = resolveRelationship(schemaView, tableId as never, inc.reference);
    if (edge.direction === 'belongs-to') {
      ensureFieldAllowed(allowedFields, edge.fkFieldId);
      need.add(edge.fkFieldId);
    } else {
      for (const pk of table.primaryKey) {
        ensureFieldAllowed(allowedFields, pk);
        need.add(pk);
      }
    }
  }
  return {
    ...query,
    select: [...need].map((id) => fieldIdSchema.parse(id)),
  };
}

function authorizeIncludeHop(
  policy: PolicyService,
  actor: PolicyActor,
  databaseAlias: string,
  edge: ResolvedRelationship,
  include: Include,
): { fields: FieldSet; rowFilter: RowPredicate | null } {
  const resource = `db/${databaseAlias}/table/${edge.targetTableId}`;
  const decision = policy.decide(actor, resource, 'read' satisfies Operation);
  if (!decision.allow) throw denied();

  // FK must be readable on the FK-owning table (existence of the hop).
  const fkResource = `db/${databaseAlias}/table/${edge.fkOwnerTableId}`;
  const fkDecision = policy.decide(actor, fkResource, 'read');
  if (!fkDecision.allow) throw denied();
  ensureFieldAllowed(fkDecision.fields, edge.fkFieldId);

  ensureFieldsAllowed(decision.fields, hopTargetFields(include));
  return {
    fields: decision.fields,
    rowFilter: (decision.rowFilter as RowPredicate | null) ?? null,
  };
}

async function attachSameDbIncludes(options: {
  controlDb: DatabaseSync;
  manager: BusinessDatabaseManager;
  policy: PolicyService;
  actor: PolicyActor;
  databaseAlias: string;
  physical: PhysicalSchema;
  schemaView: SchemaView;
  schemaIr: SchemaIR;
  sourceTableId: string;
  rows: readonly QueryRow[];
  includes: readonly Include[];
  rootContext: ExecuteQueryContext;
}): Promise<NestedQueryRow[]> {
  const {
    manager,
    policy,
    actor,
    databaseAlias,
    physical,
    schemaView,
    sourceTableId,
    rows,
    includes,
    rootContext,
  } = options;

  // Reject any planned cross-db edge here — those are attached separately.
  const sameDbIncludes = includes.filter((inc) => {
    const edge = resolveRelationship(schemaView, sourceTableId as never, inc.reference);
    return edge.kind === 'same-db';
  });
  if (sameDbIncludes.length === 0) return rows.map((r) => ({ ...r }));

  return attachIncludes({
    manager,
    databaseAlias,
    physical,
    schemaView,
    sourceTableId,
    rows,
    includes: sameDbIncludes,
    context: rootContext,
    authorizeHop: (edge, include) => {
      if (edge.kind !== 'same-db') {
        throw new PlatformError(
          'CAPABILITY_UNAVAILABLE',
          'cross-database includes must use gateway resolveRefs',
          { details: { capability: 'include.cross-db' } },
        );
      }
      const hop = authorizeIncludeHop(policy, actor, databaseAlias, edge, include);
      const ctx: ExecuteQueryContext = {
        predicateContext: rootContext.predicateContext,
        allowedFields: hop.fields,
      };
      if (hop.rowFilter !== null) ctx.rowFilter = hop.rowFilter;
      return ctx;
    },
  });
}

async function attachCrossDbIncludes(options: {
  controlDb: DatabaseSync;
  manager: BusinessDatabaseManager;
  policy: PolicyService;
  actor: PolicyActor;
  sourceAlias: string;
  schemaView: SchemaView;
  sourceTableId: string;
  rows: NestedQueryRow[];
  includes: readonly Include[];
  predicateContext: ExecuteQueryContext['predicateContext'];
}): Promise<NestedQueryRow[]> {
  const {
    controlDb,
    manager,
    policy,
    actor,
    sourceAlias,
    schemaView,
    sourceTableId,
    rows,
    includes,
    predicateContext,
  } = options;

  for (const include of includes) {
    const edge = resolveRelationship(schemaView, sourceTableId as never, include.reference);
    if (edge.kind !== 'cross-db' || !edge.targetSchemaId) continue;
    if (include.include && include.include.length > 0) {
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        'nested includes under a cross-database hop are not supported',
        { details: { capability: 'include.cross-db-nested' } },
      );
    }
    // Filtering the *source* by target fields would be federated — not expressible in AST.
    // include.filter on the target hop is applied in the target DB (OK).

    const targetAlias = findAliasForSchema(controlDb, edge.targetSchemaId);
    if (!targetAlias) {
      throw new PlatformError(
        'NOT_FOUND',
        `cross-database reference target schema "${edge.targetSchemaId}" is not deployed`,
      );
    }
    if (targetAlias === sourceAlias) {
      // Same physical DB hosting both schemas — still treat as separate logical resolution.
    }

    const hopResource = `db/${targetAlias}/table/${edge.targetTableId}`;
    const decision = policy.decide(actor, hopResource, 'read');
    if (!decision.allow) throw denied();
    ensureFieldsAllowed(decision.fields, hopTargetFields(include));

    // FK readable on source
    const srcDecision = policy.decide(
      actor,
      `db/${sourceAlias}/table/${edge.fkOwnerTableId}`,
      'read',
    );
    if (!srcDecision.allow) throw denied();
    ensureFieldAllowed(srcDecision.fields, edge.fkFieldId);

    const targetDep = getActiveDeployment(controlDb, targetAlias, edge.targetSchemaId);
    if (!targetDep) {
      throw new PlatformError('NOT_FOUND', 'cross-database target deployment missing');
    }
    const targetVersion = getSchemaVersion(controlDb, targetDep.schemaId, targetDep.version);
    if (!targetVersion) {
      throw new PlatformError('INTERNAL', 'cross-database target schema definition missing');
    }
    const targetPhysical = derivePhysicalSchema(
      targetVersion.definition,
      targetDep.physicalGeneration,
    );

    const keys: WireLiteral[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const raw = row[edge.fkFieldId];
      if (raw === null || raw === undefined) continue;
      const k = String(raw);
      if (seen.has(k)) continue;
      seen.add(k);
      keys.push(
        typeof raw === 'boolean'
          ? { type: 'boolean', value: raw }
          : typeof raw === 'number'
            ? { type: 'integer', value: raw }
            : { type: 'text', value: String(raw) },
      );
    }

    const hopContext: ExecuteQueryContext = {
      allowedFields: decision.fields,
      predicateContext,
    };
    if (decision.rowFilter) hopContext.rowFilter = decision.rowFilter as RowPredicate;

    const resolved = await resolveRefsInDatabase(
      manager,
      targetAlias,
      targetPhysical,
      edge.targetTableId,
      keys,
      { select: include.select, context: hopContext },
    );
    const byKey = new Map<string, ResolveRefsEntry>();
    for (const entry of resolved) {
      if (entry.key.type === 'null') continue;
      byKey.set(String(entry.key.value), entry);
    }

    for (const row of rows) {
      const bag = row._include ?? (row._include = {});
      const raw = row[edge.fkFieldId];
      if (raw === null || raw === undefined) {
        bag[edge.reference] = { cardinality: 'one', row: null };
        continue;
      }
      const entry = byKey.get(String(raw));
      if (!entry || entry.missing || entry.row === null) {
        bag[edge.reference] = { cardinality: 'one', row: null, missing: true };
      } else {
        bag[edge.reference] = { cardinality: 'one', row: entry.row };
      }
    }
  }
  return rows;
}

/**
 * After a root findById/findMany executes, attach authorized includes (same-db + cross-db).
 */
export async function nestIncludesOnResult(options: {
  controlDb: DatabaseSync;
  manager: BusinessDatabaseManager;
  policy: PolicyService;
  actor: PolicyActor;
  databaseAlias: string;
  physical: PhysicalSchema;
  schemaIr: SchemaIR;
  sourceTableId: string;
  result: ExecuteQueryResult;
  includes: readonly Include[] | undefined;
  rootContext: ExecuteQueryContext;
}): Promise<ExecuteQueryResult> {
  const { includes, result } = options;
  if (includes === undefined || includes.length === 0) return result;
  if (result.kind !== 'row' && result.kind !== 'rows') return result;

  const schemaView = schemaIrToSchemaView(options.schemaIr);
  planIncludes(schemaView, options.sourceTableId as never, includes);

  const rootRows: QueryRow[] =
    result.kind === 'row' ? (result.row ? [result.row] : []) : result.rows;

  let nested = await attachSameDbIncludes({
    ...options,
    schemaView,
    rows: rootRows,
    includes: [...includes],
  });
  nested = await attachCrossDbIncludes({
    controlDb: options.controlDb,
    manager: options.manager,
    policy: options.policy,
    actor: options.actor,
    sourceAlias: options.databaseAlias,
    schemaView,
    sourceTableId: options.sourceTableId,
    rows: nested,
    includes: [...includes],
    predicateContext: options.rootContext.predicateContext,
  });

  if (result.kind === 'row') {
    return { kind: 'row', row: nested[0] ?? null };
  }
  return result.nextCursor !== undefined
    ? { kind: 'rows', rows: nested, nextCursor: result.nextCursor }
    : { kind: 'rows', rows: nested };
}

export async function executeResolveRefs(options: {
  controlDb: DatabaseSync;
  manager: BusinessDatabaseManager;
  policy: PolicyService;
  actor: PolicyActor;
  databaseAlias: string;
  schemaIr: SchemaIR;
  physical: PhysicalSchema;
  query: Extract<Query, { op: 'resolveRefs' }>;
  predicateContext: ExecuteQueryContext['predicateContext'];
}): Promise<ExecuteQueryResult> {
  const { query, schemaIr, physical, policy, actor, databaseAlias, manager, controlDb } = options;
  const schemaView = schemaIrToSchemaView(schemaIr);
  const edge = resolveRelationship(schemaView, query.table, query.reference);
  if (edge.direction !== 'belongs-to') {
    throw new PlatformError(
      'VALIDATION_FAILED',
      'resolveRefs requires a belongs-to reference on the named table',
    );
  }
  if (edge.kind === 'platform-user') {
    throw new PlatformError(
      'CAPABILITY_UNAVAILABLE',
      'platform-user references cannot be resolved via resolveRefs',
      { details: { capability: 'resolveRefs.platform-user' } },
    );
  }

  // Authorize FK read on source table (already done by gateway for query.table) + target hop.
  let targetAlias = databaseAlias;
  let targetPhysical = physical;
  let targetTableId = edge.targetTableId;

  if (edge.kind === 'cross-db') {
    if (!edge.targetSchemaId) {
      throw new PlatformError('INTERNAL', 'cross-db reference missing schemaId');
    }
    const alias = findAliasForSchema(controlDb, edge.targetSchemaId);
    if (!alias) {
      throw new PlatformError(
        'NOT_FOUND',
        `cross-database reference target schema "${edge.targetSchemaId}" is not deployed`,
      );
    }
    targetAlias = alias;
    const dep = getActiveDeployment(controlDb, alias, edge.targetSchemaId);
    if (!dep) throw new PlatformError('NOT_FOUND', 'cross-database target deployment missing');
    const ver = getSchemaVersion(controlDb, dep.schemaId, dep.version);
    if (!ver) throw new PlatformError('INTERNAL', 'cross-database target schema missing');
    targetPhysical = derivePhysicalSchema(ver.definition, dep.physicalGeneration);
    targetTableId = edge.targetTableId;
  }

  const decision = policy.decide(actor, `db/${targetAlias}/table/${targetTableId}`, 'read');
  if (!decision.allow) throw denied();
  if (query.select) ensureFieldsAllowed(decision.fields, query.select);

  const ctx: ExecuteQueryContext = {
    allowedFields: decision.fields,
    predicateContext: options.predicateContext,
  };
  if (decision.rowFilter) ctx.rowFilter = decision.rowFilter as RowPredicate;

  const refs = await resolveRefsInDatabase(
    manager,
    targetAlias,
    targetPhysical,
    targetTableId,
    query.keys,
    { select: query.select, context: ctx },
  );
  return {
    kind: 'refs',
    refs: refs.map((r) => ({
      key: r.key,
      row: r.row,
      missing: r.missing,
    })),
  };
}

export { expandSelectForIncludes, stripIncludes, schemaIrToSchemaView };

export function prepareRootQuery(
  physical: PhysicalSchema,
  schemaView: SchemaView,
  query: Query,
  allowedFields: FieldSet,
): Query {
  if (query.op !== 'findById' && query.op !== 'findMany') {
    return query;
  }
  const expanded = expandSelectForIncludes(physical, query.table, query, schemaView, allowedFields);
  if (expanded.op === 'findById') {
    const out: FindByIdQuery = { op: 'findById', table: expanded.table, id: expanded.id };
    if (expanded.select !== undefined) out.select = expanded.select;
    return out;
  }
  const out: FindManyQuery = { op: 'findMany', table: expanded.table };
  if (expanded.filter !== undefined) out.filter = expanded.filter;
  if (expanded.orderBy !== undefined) out.orderBy = expanded.orderBy;
  if (expanded.select !== undefined) out.select = expanded.select;
  if (expanded.limit !== undefined) out.limit = expanded.limit;
  if (expanded.cursor !== undefined) out.cursor = expanded.cursor;
  return out;
}

/** Reject cascade-delete semantics across databases (logical refs never cascade). */
export function assertSafeDeleteForCrossDbRefs(
  schemaView: SchemaView,
  tableId: string,
  op: Query['op'],
): void {
  if (op !== 'delete' && op !== 'batch') return;
  const table = schemaView.tables[tableId];
  if (!table) return;
  for (const [fieldId, field] of Object.entries(table.fields)) {
    const ref = field.references;
    if (ref?.kind === 'cross-db' && ref.onDelete === 'cascade') {
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        `unsafe cross-database cascade on "${fieldId}" is not supported`,
        { details: { capability: 'crossDbCascade', fieldId } },
      );
    }
  }
  // Also: other tables with cross-db refs pointing here cannot cascade from this delete.
  for (const [tid, t] of Object.entries(schemaView.tables)) {
    if (tid === tableId) continue;
    for (const [fid, f] of Object.entries(t.fields)) {
      const ref = f.references;
      if (ref?.kind === 'cross-db' && ref.tableId === tableId && ref.onDelete === 'cascade') {
        throw new PlatformError(
          'CAPABILITY_UNAVAILABLE',
          `unsafe cross-database cascade via "${fid}" is not supported`,
          { details: { capability: 'crossDbCascade', fieldId: fid } },
        );
      }
    }
  }
}

export type { Decision };
