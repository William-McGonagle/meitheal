import { PlatformError } from '@meitheal/contracts';
import type {
  Filter,
  OrderByItem,
  Query,
  WireLiteral,
  FieldId,
  AggregateExpr,
  Include,
} from '@meitheal/query';
import { fieldIdSchema, tableIdSchema } from '@meitheal/query';
import type { SchemaIR } from '@meitheal/schema';
import type { AdapterIR, AdapterFieldEntry, FieldMapping } from './types.js';
import {
  asScalar,
  asWire,
  castWrite,
  findField,
  findTable,
  translatePatchIn,
  writeMap,
} from './translate.js';
import { physicalFieldsOf } from './capabilities.js';
import { scalarKey, scalarsEqual, type AdapterScalar } from './wire-value.js';

export interface ResolveQueryOptions {
  readonly consumerSchema: SchemaIR;
  readonly physicalSchema: SchemaIR;
}

function asFieldId(id: string): FieldId {
  return fieldIdSchema.parse(id);
}

function physicalValuesForConsumer(
  mapping: Extract<FieldMapping, { kind: 'map' }>,
  consumerValue: AdapterScalar,
  physicalEnumValues?: readonly string[],
): AdapterScalar[] {
  const fromCases = mapping.cases
    .filter((c) => scalarsEqual(c.to, consumerValue))
    .map((c) => c.from);

  if (mapping.default !== undefined && scalarsEqual(mapping.default, consumerValue)) {
    // Include all enum values not covered by cases
    if (physicalEnumValues) {
      const covered = new Set(mapping.cases.map((c) => scalarKey(c.from)));
      for (const v of physicalEnumValues) {
        const lit: AdapterScalar = { type: 'text', value: v };
        if (!covered.has(scalarKey(lit))) fromCases.push(lit);
      }
    }
  }

  // Dedupe
  const seen = new Set<string>();
  const out: AdapterScalar[] = [];
  for (const v of fromCases) {
    const k = scalarKey(v);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

function enumValuesFor(
  physicalSchema: SchemaIR,
  tableId: string,
  fieldId: string,
): readonly string[] | undefined {
  const table = physicalSchema.tables.find((t) => t.id === tableId);
  const field = table?.fields.find((f) => f.id === fieldId);
  if (field?.type.kind === 'enum') return field.type.values;
  return undefined;
}

function rewriteLiteralForWrite(entry: AdapterFieldEntry, lit: WireLiteral): WireLiteral {
  const m = entry.mapping;
  switch (m.kind) {
    case 'field':
      return lit;
    case 'cast':
      return asWire(castWrite(m, asScalar(lit)));
    case 'map':
      return asWire(writeMap(m, asScalar(lit)));
    case 'default':
      return lit;
    case 'constant':
    case 'coalesce':
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        `cannot rewrite literal through ${m.kind} mapping`,
      );
  }
}

/**
 * Rewrite a consumer filter onto physical fields. Constant fields fold to
 * tautology/contradiction. Map eq becomes `in` over matching physical values.
 */
function rewriteFilter(
  adapter: AdapterIR,
  consumerTableId: string,
  physicalTableId: string,
  filter: Filter,
  physicalSchema: SchemaIR,
): Filter | 'TRUE' | 'FALSE' {
  switch (filter.op) {
    case 'and': {
      const args: Filter[] = [];
      for (const a of filter.args) {
        const r = rewriteFilter(adapter, consumerTableId, physicalTableId, a, physicalSchema);
        if (r === 'FALSE') return 'FALSE';
        if (r === 'TRUE') continue;
        args.push(r);
      }
      if (args.length === 0) return 'TRUE';
      if (args.length === 1) return args[0]!;
      return { op: 'and', args };
    }
    case 'or': {
      const args: Filter[] = [];
      for (const a of filter.args) {
        const r = rewriteFilter(adapter, consumerTableId, physicalTableId, a, physicalSchema);
        if (r === 'TRUE') return 'TRUE';
        if (r === 'FALSE') continue;
        args.push(r);
      }
      if (args.length === 0) return 'FALSE';
      if (args.length === 1) return args[0]!;
      return { op: 'or', args };
    }
    case 'not': {
      const r = rewriteFilter(
        adapter,
        consumerTableId,
        physicalTableId,
        filter.arg,
        physicalSchema,
      );
      if (r === 'TRUE') return 'FALSE';
      if (r === 'FALSE') return 'TRUE';
      return { op: 'not', arg: r };
    }
    default: {
      const entry = findField(adapter, consumerTableId, filter.field);
      if (!entry) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          `filter references unmapped consumer field "${filter.field}"`,
        );
      }
      if (!entry.capabilities.filterable) {
        throw new PlatformError(
          'CAPABILITY_UNAVAILABLE',
          `consumer field "${filter.field}" is not filterable through this adapter`,
        );
      }

      const m = entry.mapping;

      if (m.kind === 'constant') {
        return foldConstantFilter(filter, m.value);
      }

      if (m.kind === 'coalesce') {
        throw new PlatformError(
          'CAPABILITY_UNAVAILABLE',
          `cannot filter through coalesce on "${filter.field}"`,
        );
      }

      const physicalIds = physicalFieldsOf(m);
      if (physicalIds.length !== 1) {
        throw new PlatformError(
          'CAPABILITY_UNAVAILABLE',
          `filter on "${filter.field}" touches multiple physical fields`,
        );
      }
      const physicalField = asFieldId(physicalIds[0]!);

      if (m.kind === 'map') {
        return rewriteMapFilter(
          filter,
          m,
          physicalField,
          enumValuesFor(physicalSchema, physicalTableId, physicalField),
        );
      }

      if (m.kind === 'cast') {
        return rewriteCastFilter(filter, entry, physicalField);
      }

      if (m.kind === 'default') {
        return rewriteDefaultFilter(filter, m, physicalField);
      }

      // field identity
      return rewriteFieldFilter(filter, physicalField);
    }
  }
}

function foldConstantFilter(
  filter: Filter & { field: FieldId },
  constant: AdapterScalar,
): 'TRUE' | 'FALSE' {
  switch (filter.op) {
    case 'eq':
      return scalarsEqual(asScalar(filter.value), constant) ? 'TRUE' : 'FALSE';
    case 'ne':
      return scalarsEqual(asScalar(filter.value), constant) ? 'FALSE' : 'TRUE';
    case 'in': {
      const hit = filter.values.some((v) => scalarsEqual(asScalar(v), constant));
      return hit ? 'TRUE' : 'FALSE';
    }
    case 'isNull':
      return constant.type === 'null' ? 'TRUE' : 'FALSE';
    case 'isNotNull':
      return constant.type !== 'null' ? 'TRUE' : 'FALSE';
    default:
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        `operator ${filter.op} on constant field is unsupported`,
      );
  }
}

function rewriteMapFilter(
  filter: Filter & { field: FieldId },
  mapping: Extract<FieldMapping, { kind: 'map' }>,
  physicalField: FieldId,
  enumValues: readonly string[] | undefined,
): Filter | 'TRUE' | 'FALSE' {
  switch (filter.op) {
    case 'eq': {
      const phys = physicalValuesForConsumer(mapping, asScalar(filter.value), enumValues);
      if (phys.length === 0) return 'FALSE';
      if (phys.length === 1) {
        return { op: 'eq', field: physicalField, value: asWire(phys[0]!) };
      }
      return {
        op: 'in',
        field: physicalField,
        values: phys.map(asWire),
      };
    }
    case 'ne': {
      const phys = physicalValuesForConsumer(mapping, asScalar(filter.value), enumValues);
      if (phys.length === 0) return 'TRUE';
      if (phys.length === 1) {
        return { op: 'ne', field: physicalField, value: asWire(phys[0]!) };
      }
      // NOT IN
      return {
        op: 'not',
        arg: { op: 'in', field: physicalField, values: phys.map(asWire) },
      };
    }
    case 'in': {
      const all: AdapterScalar[] = [];
      for (const v of filter.values) {
        all.push(...physicalValuesForConsumer(mapping, asScalar(v), enumValues));
      }
      const seen = new Set<string>();
      const uniq: AdapterScalar[] = [];
      for (const p of all) {
        const k = scalarKey(p);
        if (seen.has(k)) continue;
        seen.add(k);
        uniq.push(p);
      }
      if (uniq.length === 0) return 'FALSE';
      return { op: 'in', field: physicalField, values: uniq.map(asWire) };
    }
    case 'isNull':
    case 'isNotNull':
      return { ...filter, field: physicalField };
    default:
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        `operator ${filter.op} through value map is unsupported`,
      );
  }
}

function rewriteCastFilter(
  filter: Filter & { field: FieldId },
  entry: AdapterFieldEntry,
  physicalField: FieldId,
): Filter {
  const rewriteVal = (lit: WireLiteral): WireLiteral => rewriteLiteralForWrite(entry, lit);
  switch (filter.op) {
    case 'eq':
    case 'ne':
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte':
      return { ...filter, field: physicalField, value: rewriteVal(filter.value) };
    case 'in':
      return {
        op: 'in',
        field: physicalField,
        values: filter.values.map(rewriteVal),
      };
    case 'isNull':
    case 'isNotNull':
      return { ...filter, field: physicalField };
    case 'startsWith':
    case 'contains':
      return { ...filter, field: physicalField };
    default:
      throw new PlatformError('CAPABILITY_UNAVAILABLE', `unsupported filter op through cast`);
  }
}

function rewriteDefaultFilter(
  filter: Filter & { field: FieldId },
  mapping: Extract<FieldMapping, { kind: 'default' }>,
  physicalField: FieldId,
): Filter {
  // eq on the default value matches null OR the value itself
  if (filter.op === 'eq' && scalarsEqual(asScalar(filter.value), mapping.value)) {
    return {
      op: 'or',
      args: [
        { op: 'isNull', field: physicalField },
        { op: 'eq', field: physicalField, value: filter.value },
      ],
    };
  }
  return rewriteFieldFilter(filter, physicalField);
}

function rewriteFieldFilter(filter: Filter & { field: FieldId }, physicalField: FieldId): Filter {
  switch (filter.op) {
    case 'eq':
    case 'ne':
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte':
    case 'startsWith':
    case 'contains':
    case 'isNull':
    case 'isNotNull':
      return { ...filter, field: physicalField };
    case 'in':
      return { op: 'in', field: physicalField, values: filter.values };
    default:
      throw new PlatformError('CAPABILITY_UNAVAILABLE', `unsupported filter rewrite`);
  }
}

function rewriteOrderBy(
  adapter: AdapterIR,
  consumerTableId: string,
  orderBy: readonly OrderByItem[],
): OrderByItem[] {
  return orderBy.map((o) => {
    const entry = findField(adapter, consumerTableId, o.field);
    if (!entry) {
      throw new PlatformError(
        'VALIDATION_FAILED',
        `orderBy references unmapped field "${o.field}"`,
      );
    }
    if (!entry.capabilities.sortable) {
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        `consumer field "${o.field}" is not sortable through this adapter`,
      );
    }
    const ids = physicalFieldsOf(entry.mapping);
    if (ids.length !== 1) {
      throw new PlatformError('CAPABILITY_UNAVAILABLE', `orderBy on "${o.field}" is ambiguous`);
    }
    const item: OrderByItem = {
      field: asFieldId(ids[0]!),
      direction: o.direction,
    };
    if (o.nulls !== undefined) item.nulls = o.nulls;
    return item;
  });
}

function rewriteSelect(
  adapter: AdapterIR,
  consumerTableId: string,
  select: readonly FieldId[],
): FieldId[] {
  return select.map((fid) => {
    const entry = findField(adapter, consumerTableId, fid);
    if (!entry) {
      throw new PlatformError('VALIDATION_FAILED', `select references unmapped field "${fid}"`);
    }
    if (!entry.capabilities.readable) {
      throw new PlatformError('CAPABILITY_UNAVAILABLE', `field "${fid}" is not readable`);
    }
    const ids = physicalFieldsOf(entry.mapping);
    if (ids.length !== 1) {
      // constant has 0 — selecting a constant still needs a placeholder; reject for now
      if (entry.mapping.kind === 'constant') {
        throw new PlatformError(
          'CAPABILITY_UNAVAILABLE',
          `selecting constant field "${fid}" requires client-side projection; omit from select and use translateRowOut`,
        );
      }
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        `select on "${fid}" maps to multiple physical fields`,
      );
    }
    return asFieldId(ids[0]!);
  });
}

function rewriteAggregates(
  adapter: AdapterIR,
  consumerTableId: string,
  aggregates: readonly AggregateExpr[],
): AggregateExpr[] {
  return aggregates.map((agg) => {
    if (agg.fn === 'count' && agg.field === undefined) {
      return { ...agg };
    }
    const field = agg.field;
    if (field === undefined) {
      throw new PlatformError('VALIDATION_FAILED', `aggregate missing field`);
    }
    const entry = findField(adapter, consumerTableId, field);
    if (!entry) {
      throw new PlatformError(
        'VALIDATION_FAILED',
        `aggregate references unmapped field "${field}"`,
      );
    }
    // Only identity/cast (order-preserving numeric) aggregates are exact
    if (entry.mapping.kind !== 'field' && entry.mapping.kind !== 'cast') {
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        `aggregate through ${entry.mapping.kind} mapping on "${field}" is not exact`,
      );
    }
    const ids = physicalFieldsOf(entry.mapping);
    if (ids.length !== 1) {
      throw new PlatformError('CAPABILITY_UNAVAILABLE', `ambiguous aggregate field`);
    }
    if (agg.fn === 'count') {
      return { ...agg, field: asFieldId(ids[0]!) };
    }
    return { ...agg, field: asFieldId(ids[0]!) };
  });
}

function rewriteInclude(
  _adapter: AdapterIR,
  includes: readonly Include[] | undefined,
): Include[] | undefined {
  if (includes === undefined) return undefined;
  if (includes.length > 0) {
    throw new PlatformError(
      'CAPABILITY_UNAVAILABLE',
      'include/relation rewrite through adapters is not supported in this phase',
    );
  }
  return [];
}

function maybeFilter(
  adapter: AdapterIR,
  consumerTableId: string,
  physicalTableId: string,
  filter: Filter | undefined,
  physicalSchema: SchemaIR,
): Filter | undefined {
  if (filter === undefined) return undefined;
  const r = rewriteFilter(adapter, consumerTableId, physicalTableId, filter, physicalSchema);
  if (r === 'TRUE') return undefined;
  if (r === 'FALSE') {
    // Unsatisfiable — encode as a contradiction the gateway can short-circuit
    // Use an impossible eq on primary path: empty in-list is invalid, so use
    // a well-formed contradiction via and of contradictory eqs when possible.
    // Prefer: isNull AND isNotNull on a known physical field from the table.
    const table = findTable(adapter, consumerTableId);
    const firstField = table?.fields.find((f) => physicalFieldsOf(f.mapping).length === 1);
    if (!firstField) {
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        'filter folded to false but no physical field available for contradiction',
      );
    }
    const pf = asFieldId(physicalFieldsOf(firstField.mapping)[0]!);
    return {
      op: 'and',
      args: [
        { op: 'isNull', field: pf },
        { op: 'isNotNull', field: pf },
      ],
    };
  }
  return r;
}

/**
 * Rewrite a consumer-contract Query AST into a physical-contract Query AST.
 * Ambiguous or unsupported paths fail with CAPABILITY_UNAVAILABLE / VALIDATION_FAILED.
 */
export function resolveQuery(
  adapter: AdapterIR,
  consumerQuery: Query,
  options: ResolveQueryOptions,
): Query {
  const { physicalSchema } = options;

  const resolveTable = (consumerTableId: string) => {
    const table = findTable(adapter, consumerTableId);
    if (!table) {
      throw new PlatformError(
        'VALIDATION_FAILED',
        `no adapter mapping for table "${consumerTableId}"`,
      );
    }
    return table;
  };

  switch (consumerQuery.op) {
    case 'findById': {
      const table = resolveTable(consumerQuery.table);
      const q: Query = {
        op: 'findById',
        table: tableIdSchema.parse(table.physicalTableId),
        id: consumerQuery.id,
      };
      if (consumerQuery.select !== undefined) {
        q.select = rewriteSelect(adapter, table.consumerTableId, consumerQuery.select);
      }
      const inc = rewriteInclude(adapter, consumerQuery.include);
      if (inc !== undefined) q.include = inc;
      return q;
    }
    case 'findMany': {
      const table = resolveTable(consumerQuery.table);
      const q: Query = {
        op: 'findMany',
        table: tableIdSchema.parse(table.physicalTableId),
      };
      const filter = maybeFilter(
        adapter,
        table.consumerTableId,
        table.physicalTableId,
        consumerQuery.filter,
        physicalSchema,
      );
      if (filter !== undefined) q.filter = filter;
      if (consumerQuery.orderBy !== undefined) {
        q.orderBy = rewriteOrderBy(adapter, table.consumerTableId, consumerQuery.orderBy);
      }
      if (consumerQuery.select !== undefined) {
        q.select = rewriteSelect(adapter, table.consumerTableId, consumerQuery.select);
      }
      const inc = rewriteInclude(adapter, consumerQuery.include);
      if (inc !== undefined) q.include = inc;
      if (consumerQuery.limit !== undefined) q.limit = consumerQuery.limit;
      if (consumerQuery.cursor !== undefined) q.cursor = consumerQuery.cursor;
      return q;
    }
    case 'create': {
      const table = resolveTable(consumerQuery.table);
      const data = translatePatchIn(adapter, table.consumerTableId, consumerQuery.data);
      const q: Query = {
        op: 'create',
        table: tableIdSchema.parse(table.physicalTableId),
        data,
      };
      if (consumerQuery.idempotencyKey !== undefined) {
        q.idempotencyKey = consumerQuery.idempotencyKey;
      }
      return q;
    }
    case 'update': {
      const table = resolveTable(consumerQuery.table);
      const data = translatePatchIn(adapter, table.consumerTableId, consumerQuery.data);
      const q: Query = {
        op: 'update',
        table: tableIdSchema.parse(table.physicalTableId),
        id: consumerQuery.id,
        data,
      };
      // Optimistic concurrency passes through unchanged
      if (consumerQuery.expectedRevision !== undefined) {
        q.expectedRevision = consumerQuery.expectedRevision;
      }
      if (consumerQuery.idempotencyKey !== undefined) {
        q.idempotencyKey = consumerQuery.idempotencyKey;
      }
      return q;
    }
    case 'delete': {
      const table = resolveTable(consumerQuery.table);
      const q: Query = {
        op: 'delete',
        table: tableIdSchema.parse(table.physicalTableId),
        id: consumerQuery.id,
      };
      if (consumerQuery.expectedRevision !== undefined) {
        q.expectedRevision = consumerQuery.expectedRevision;
      }
      if (consumerQuery.idempotencyKey !== undefined) {
        q.idempotencyKey = consumerQuery.idempotencyKey;
      }
      return q;
    }
    case 'count': {
      const table = resolveTable(consumerQuery.table);
      const q: Query = {
        op: 'count',
        table: tableIdSchema.parse(table.physicalTableId),
      };
      const filter = maybeFilter(
        adapter,
        table.consumerTableId,
        table.physicalTableId,
        consumerQuery.filter,
        physicalSchema,
      );
      if (filter !== undefined) q.filter = filter;
      return q;
    }
    case 'aggregate': {
      const table = resolveTable(consumerQuery.table);
      const q: Query = {
        op: 'aggregate',
        table: tableIdSchema.parse(table.physicalTableId),
        aggregates: rewriteAggregates(adapter, table.consumerTableId, consumerQuery.aggregates),
      };
      const filter = maybeFilter(
        adapter,
        table.consumerTableId,
        table.physicalTableId,
        consumerQuery.filter,
        physicalSchema,
      );
      if (filter !== undefined) q.filter = filter;
      return q;
    }
    case 'batch': {
      return {
        op: 'batch',
        items: consumerQuery.items.map((item) => {
          const resolved = resolveQuery(adapter, item, options);
          if (resolved.op !== 'create' && resolved.op !== 'update' && resolved.op !== 'delete') {
            throw new PlatformError('INTERNAL', 'batch item resolved to non-write');
          }
          return resolved;
        }),
      };
    }
    case 'resolveRefs':
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        'resolveRefs through adapters is not supported (relationship rewrite is not exact)',
      );
  }
}
