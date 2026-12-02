import type { Query, BatchItem } from './ast.js';
import type { AggregateExpr } from './aggregate.js';
import type { Filter } from './filter.js';
import type { FieldId, ReferenceId, TableId } from './ids.js';
import type { Include } from './include.js';
import type { OrderByItem } from './ordering.js';
import { resolveRelationship, type ResolvedRelationship } from './relationships.js';
import type { SchemaView } from './schema-view.js';

/**
 * Collect every stable field ID referenced in select, filter, order, aggregate
 * and include trees. Essential so the gateway can authorize fields used in
 * filters/sorts/aggregates — not only the projection (spec 05.04 / 06.03).
 *
 * Note: include field IDs are collected here for structural completeness, but
 * they belong to *target* tables. Prefer {@link collectRootFieldRefs} +
 * {@link collectIncludeFieldAuth} when authorizing per hop (06.05).
 */
export function collectFieldRefs(query: Query): FieldId[] {
  const seen = new Set<string>();
  const out: FieldId[] = [];

  const add = (field: FieldId): void => {
    if (seen.has(field)) return;
    seen.add(field);
    out.push(field);
  };

  const walkFilter = (filter: Filter | undefined): void => {
    if (filter === undefined) return;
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

  const walkOrder = (orderBy: readonly OrderByItem[] | undefined): void => {
    if (orderBy === undefined) return;
    for (const o of orderBy) add(o.field);
  };

  const walkSelect = (select: readonly FieldId[] | undefined): void => {
    if (select === undefined) return;
    for (const f of select) add(f);
  };

  const walkInclude = (includes: readonly Include[] | undefined): void => {
    if (includes === undefined) return;
    for (const inc of includes) {
      // Target select/filter/order fields only — FK hop auth is per-table via
      // collectIncludeFieldAuth / gateway (reference id is not always a root field).
      walkSelect(inc.select);
      walkFilter(inc.filter);
      walkOrder(inc.orderBy);
      walkInclude(inc.include);
    }
  };

  const walkAggregates = (aggregates: readonly AggregateExpr[]): void => {
    for (const agg of aggregates) {
      if (agg.fn === 'count') {
        if (agg.field !== undefined) add(agg.field);
      } else {
        add(agg.field);
      }
    }
  };

  const walkData = (data: Record<string, unknown>): void => {
    for (const key of Object.keys(data)) add(key as FieldId);
  };

  const walkWrite = (item: BatchItem): void => {
    switch (item.op) {
      case 'create':
        walkData(item.data);
        return;
      case 'update':
        walkData(item.data);
        return;
      case 'delete':
        return;
    }
  };

  switch (query.op) {
    case 'findById':
      walkSelect(query.select);
      walkInclude(query.include);
      break;
    case 'findMany':
      walkSelect(query.select);
      walkFilter(query.filter);
      walkOrder(query.orderBy);
      walkInclude(query.include);
      break;
    case 'create':
      walkWrite(query);
      break;
    case 'update':
      walkWrite(query);
      break;
    case 'delete':
      break;
    case 'count':
      walkFilter(query.filter);
      break;
    case 'aggregate':
      walkFilter(query.filter);
      walkAggregates(query.aggregates);
      break;
    case 'batch':
      for (const item of query.items) walkWrite(item);
      break;
    case 'resolveRefs':
      add(query.reference as unknown as FieldId);
      walkSelect(query.select);
      break;
  }

  return out;
}

function walkFilterFields(filter: Filter | undefined, add: (f: FieldId) => void): void {
  if (filter === undefined) return;
  switch (filter.op) {
    case 'and':
    case 'or':
      for (const a of filter.args) walkFilterFields(a, add);
      return;
    case 'not':
      walkFilterFields(filter.arg, add);
      return;
    default:
      add(filter.field);
  }
}

/** Field IDs that apply to the root table only (excludes include target fields). */
export function collectRootFieldRefs(query: Query): FieldId[] {
  const seen = new Set<string>();
  const out: FieldId[] = [];
  const add = (field: FieldId): void => {
    if (seen.has(field)) return;
    seen.add(field);
    out.push(field);
  };

  const walkSelect = (select: readonly FieldId[] | undefined): void => {
    if (select === undefined) return;
    for (const f of select) add(f);
  };
  const walkOrder = (orderBy: readonly OrderByItem[] | undefined): void => {
    if (orderBy === undefined) return;
    for (const o of orderBy) add(o.field);
  };

  switch (query.op) {
    case 'findById':
      walkSelect(query.select);
      break;
    case 'findMany':
      walkSelect(query.select);
      walkFilterFields(query.filter, add);
      walkOrder(query.orderBy);
      break;
    case 'create':
    case 'update':
      for (const key of Object.keys(query.data)) add(key as FieldId);
      break;
    case 'delete':
      break;
    case 'count':
      walkFilterFields(query.filter, add);
      break;
    case 'aggregate':
      walkFilterFields(query.filter, add);
      for (const agg of query.aggregates) {
        if (agg.fn === 'count') {
          if (agg.field !== undefined) add(agg.field);
        } else {
          add(agg.field);
        }
      }
      break;
    case 'batch':
      for (const item of query.items) {
        if (item.op === 'create' || item.op === 'update') {
          for (const key of Object.keys(item.data)) add(key as FieldId);
        }
      }
      break;
    case 'resolveRefs':
      add(query.reference as unknown as FieldId);
      break;
  }
  return out;
}

export type IncludeFieldAuth = {
  readonly reference: ReferenceId;
  readonly edge: ResolvedRelationship;
  readonly targetTableId: TableId;
  /** Fields on the target table used by select/filter/order of this hop. */
  readonly fields: readonly FieldId[];
  /** FK field that must be readable on the FK-owning table. */
  readonly fkFieldId: FieldId;
};

/**
 * Per-hop field lists for include authorization. Requires a schema view with references.
 */
export function collectIncludeFieldAuth(
  view: SchemaView,
  sourceTableId: TableId,
  includes: readonly Include[] | undefined,
): IncludeFieldAuth[] {
  if (includes === undefined || includes.length === 0) return [];
  const out: IncludeFieldAuth[] = [];

  const walk = (tableId: TableId, list: readonly Include[]): void => {
    for (const inc of list) {
      const edge = resolveRelationship(view, tableId, inc.reference);
      const fields: FieldId[] = [];
      const seen = new Set<string>();
      const add = (f: FieldId): void => {
        if (seen.has(f)) return;
        seen.add(f);
        fields.push(f);
      };
      if (inc.select) for (const f of inc.select) add(f);
      walkFilterFields(inc.filter, add);
      if (inc.orderBy) for (const o of inc.orderBy) add(o.field);
      out.push({
        reference: inc.reference,
        edge,
        targetTableId: edge.targetTableId,
        fields,
        fkFieldId: edge.fkFieldId,
      });
      if (inc.include && inc.include.length > 0) {
        walk(edge.targetTableId, inc.include);
      }
    }
  };

  walk(sourceTableId, includes);
  return out;
}
