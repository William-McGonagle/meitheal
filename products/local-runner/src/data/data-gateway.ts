import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, isValidVersion } from '@meitheal/contracts';
import { andPredicates, type Decision, type Operation, type RowPredicate } from '@meitheal/policy';
import {
  collectRootFieldRefs,
  fieldIdSchema,
  querySchema,
  validateQuery,
  type Include,
  type Query,
  type WireLiteral,
} from '@meitheal/query';
import {
  derivePhysicalSchema,
  executeQuery,
  getActiveDeployment,
  getLogicalDatabase,
  getSchemaVersion,
  physicalToSchemaView,
  type BusinessDatabaseManager,
  type ExecuteQueryResult,
  type PhysicalSchema,
  type QueryRow,
  type ValueType,
} from '@meitheal/adapter-sqlite';
import {
  authorizeAdapted,
  deriveAdapter,
  physicalFieldsOf,
  resolveQuery,
  translateRowOut,
  type AdapterIR,
  type ExplicitMappings,
} from '@meitheal/compatibility';
import type { SchemaIR } from '@meitheal/schema';
import { formatRequiredMappings, type AdapterStore } from './adapter-store.js';
import {
  assertSafeDeleteForCrossDbRefs,
  executeResolveRefs,
  nestIncludesOnResult,
  prepareRootQuery,
  schemaIrToSchemaView,
} from './data-includes.js';
import type { PolicyActor, PolicyService } from '../auth/policy-service.js';

/**
 * The ONLY path from a caller to business data. Order of checks (spec 06.03 / 05.03–05.04):
 *  1. structural validation of the query (no schema knowledge);
 *  2. policy decision per table and operation (default deny) BEFORE schema/database lookup
 *     (no existence probing);
 *  3. when `consumerVersion` differs from the deployed version: load consumer + physical IRs,
 *     derive the adapter (explicit mappings from the workspace adapter store), rewrite the
 *     query, authorize on **physical** stable field IDs via `authorizeAdapted` /
 *     `requiredPhysicalFields`, execute, then `translateRowOut` back to the consumer shape;
 *  4. otherwise: field authorization over every referenced field and row predicates as before;
 *  5. execution through the parameterized compiler.
 *
 * Known limitation (05.08 fixture): an explicit old-client `active=false` patch on a row whose
 * physical `status` is `'suspended'` writes `'inactive'`. Preserving `'suspended'` would need a
 * read-modify conditional write outside the pure adapter. Patches that omit `active` leave
 * `status` untouched; `industry` is never present in consumer patches so updates never erase it.
 *
 * Identity is the authenticated actor handed in by the trusted HTTP boundary; it never comes
 * from the request.
 */

export interface DataRequest {
  database: string;
  schemaId: string;
  /** Untrusted query AST (validated here). */
  query: unknown;
  /**
   * Optional exact semver of the client's pinned schema contract. Absent or equal to the
   * deployed version → no translation. Different → version-translation path.
   */
  consumerVersion?: string | undefined;
}

export interface AdaptedMeta {
  readonly consumerVersion: string;
  readonly physicalVersion: string;
}

export interface DataGatewayResponse {
  readonly result: ExecuteQueryResult;
  readonly adapted?: AdaptedMeta;
}

export interface DataGateway {
  execute(actor: PolicyActor, request: DataRequest): Promise<DataGatewayResponse>;
}

const READ_OPS = new Set(['findById', 'findMany', 'count', 'aggregate', 'resolveRefs']);
const EMPTY_MAPPINGS: ExplicitMappings = { fields: [] };

function operationFor(op: Query['op']): Operation {
  if (READ_OPS.has(op)) return 'read';
  if (op === 'create' || op === 'update' || op === 'delete') return op;
  throw new PlatformError('INVALID_REQUEST', 'Unsupported operation');
}

function denied(): PlatformError {
  return new PlatformError('PERMISSION_DENIED', 'You do not have permission to do this');
}

type FieldSet = 'all' | readonly string[];

function intersectFields(a: FieldSet, b: FieldSet): FieldSet {
  if (a === 'all') return b;
  if (b === 'all') return a;
  const set = new Set(b);
  return a.filter((f) => set.has(f));
}

/** Merge decisions that must ALL hold for one request (batches): fields intersect, row filters AND. */
function merge(decisions: readonly Decision[]): {
  fields: FieldSet;
  rowFilter: RowPredicate | null;
} {
  let fields: FieldSet = 'all';
  let rowFilter: RowPredicate | null = null;
  for (const d of decisions) {
    fields = intersectFields(fields, d.fields);
    rowFilter = andPredicates(rowFilter, d.rowFilter as RowPredicate | null);
  }
  return { fields, rowFilter };
}

function project(result: ExecuteQueryResult, readFields: FieldSet | undefined): ExecuteQueryResult {
  const keep = (row: Record<string, unknown> | null): Record<string, unknown> | null => {
    if (row === null) return null;
    if (readFields === undefined) return null;
    if (readFields === 'all') return row;
    const allowed = new Set(readFields);
    return Object.fromEntries(
      Object.entries(row).filter(
        ([k]) => allowed.has(k) || k === '_platform_rev' || k === '_include',
      ),
    );
  };
  if (result.kind === 'write') return { ...result, row: keep(result.row) };
  if (result.kind === 'batch') {
    return { kind: 'batch', results: result.results.map((r) => project(r, readFields)) };
  }
  if (result.kind === 'refs') return result;
  return result;
}

function decodedToWire(type: ValueType, value: unknown): WireLiteral {
  if (value === null || value === undefined) return { type: 'null' };
  switch (type.type) {
    case 'text':
    case 'enum':
    case 'date':
      return { type: 'text', value: String(value) };
    case 'uuid':
      return { type: 'uuid', value: String(value) };
    case 'integer':
      return { type: 'integer', value: value as number };
    case 'bigint':
      return { type: 'bigint', value: String(value) } as WireLiteral;
    case 'decimal':
      return { type: 'decimal', value: String(value) } as WireLiteral;
    case 'boolean':
      return { type: 'boolean', value: value as boolean };
    case 'timestamp':
      return { type: 'timestamp', value: String(value) } as WireLiteral;
    case 'json':
      return { type: 'json', value: value as never };
    default: {
      const _exhaustive: never = type;
      void _exhaustive;
      throw new PlatformError('INTERNAL', 'Unsupported physical value type');
    }
  }
}

function wireToDecoded(lit: WireLiteral): unknown {
  if (lit.type === 'null') return null;
  return lit.value;
}

function rowToWire(
  physical: PhysicalSchema,
  tableId: string,
  row: QueryRow,
): Record<string, WireLiteral> {
  const table = physical.tables[tableId];
  if (!table) {
    throw new PlatformError('INTERNAL', 'Physical table missing during row translation');
  }
  const out: Record<string, WireLiteral> = Object.create(null) as Record<string, WireLiteral>;
  for (const [key, value] of Object.entries(row)) {
    if (key === '_platform_rev') continue;
    const field = table.fields[key];
    if (!field) continue;
    out[key] = decodedToWire(field.type, value);
  }
  return out;
}

function consumerRowFromWire(wire: Record<string, WireLiteral>, rev: number | undefined): QueryRow {
  const out: QueryRow = {};
  for (const [k, v] of Object.entries(wire)) {
    out[k] = wireToDecoded(v);
  }
  if (rev !== undefined) out._platform_rev = rev;
  return out;
}

/** Consumer fields whose physical lineage is entirely within `allowed`. */
function consumerFieldsAllowed(
  adapter: AdapterIR,
  consumerTableId: string,
  allowed: FieldSet,
): string[] {
  const table = adapter.tables.find((t) => t.consumerTableId === consumerTableId);
  if (!table) return [];
  if (allowed === 'all') return table.fields.map((f) => f.consumerFieldId);
  const set = new Set(allowed);
  return table.fields
    .filter((f) => physicalFieldsOf(f.mapping).every((p) => set.has(p)))
    .map((f) => f.consumerFieldId);
}

function projectConsumerRow(
  adapter: AdapterIR,
  consumerTableId: string,
  row: QueryRow,
  allowedPhysical: FieldSet,
  select: readonly string[] | undefined,
): QueryRow {
  const allowedConsumer = new Set(consumerFieldsAllowed(adapter, consumerTableId, allowedPhysical));
  const selectSet = select === undefined || select.length === 0 ? null : new Set(select);
  const out: QueryRow = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === '_platform_rev') {
      out._platform_rev = v as number;
      continue;
    }
    if (!allowedConsumer.has(k)) continue;
    if (selectSet && !selectSet.has(k)) continue;
    out[k] = v;
  }
  return out;
}

/** Narrow adapter tables to a consumer field subset so translateRowOut does not require denied physical columns. */
function adapterProjecting(
  adapter: AdapterIR,
  consumerTableId: string,
  consumerFieldIds: readonly string[],
): AdapterIR {
  const want = new Set(consumerFieldIds);
  return {
    ...adapter,
    tables: adapter.tables.map((t) =>
      t.consumerTableId !== consumerTableId
        ? t
        : { ...t, fields: t.fields.filter((f) => want.has(f.consumerFieldId)) },
    ),
  };
}

function translateResult(
  adapter: AdapterIR,
  physical: PhysicalSchema,
  consumerTableId: string,
  result: ExecuteQueryResult,
  allowedPhysical: FieldSet,
  consumerSelect: readonly string[] | undefined,
  readFieldsForWrite: FieldSet | undefined,
): ExecuteQueryResult {
  const translateOne = (row: QueryRow | null): QueryRow | null => {
    if (row === null) return null;
    const allowedConsumer = consumerFieldsAllowed(adapter, consumerTableId, allowedPhysical);
    const selectSet =
      consumerSelect === undefined || consumerSelect.length === 0 ? null : new Set(consumerSelect);
    const projectIds = allowedConsumer.filter((id) => selectSet === null || selectSet.has(id));
    const wire = rowToWire(physical, consumerTableId, row);
    const consumerWire = translateRowOut(
      adapterProjecting(adapter, consumerTableId, projectIds),
      consumerTableId,
      wire,
    );
    const decoded = consumerRowFromWire(consumerWire, row._platform_rev);
    return projectConsumerRow(adapter, consumerTableId, decoded, allowedPhysical, consumerSelect);
  };

  switch (result.kind) {
    case 'row':
      return { kind: 'row', row: translateOne(result.row) };
    case 'rows': {
      const rows = result.rows.map((r) => translateOne(r)!);
      return result.nextCursor !== undefined
        ? { kind: 'rows', rows, nextCursor: result.nextCursor }
        : { kind: 'rows', rows };
    }
    case 'write': {
      if (readFieldsForWrite === undefined) {
        return { ...result, row: null };
      }
      const translated = translateOne(result.row);
      if (translated === null) return { ...result, row: null };
      // readFieldsForWrite are physical — project via consumer lineage.
      return {
        ...result,
        row: projectConsumerRow(
          adapter,
          consumerTableId,
          translated,
          readFieldsForWrite,
          undefined,
        ),
      };
    }
    case 'batch':
      return {
        kind: 'batch',
        results: result.results.map((r) =>
          translateResult(
            adapter,
            physical,
            consumerTableId,
            r,
            allowedPhysical,
            consumerSelect,
            readFieldsForWrite,
          ),
        ),
      };
    case 'count':
    case 'aggregates':
    case 'refs':
      return result;
  }
}

/**
 * Strip physical field ids the consumer contract does not name from error messages/details
 * so adapted clients never learn about fields they do not know.
 */
function sanitizeAdaptedError(error: unknown, adapter: AdapterIR, consumerTableId: string): never {
  if (!(error instanceof PlatformError)) throw error;
  if (error.code === 'PERMISSION_DENIED') throw denied();

  const known = new Set<string>();
  const table = adapter.tables.find((t) => t.consumerTableId === consumerTableId);
  if (table) {
    for (const f of table.fields) known.add(f.consumerFieldId);
  }
  known.add('_platform_rev');

  const scrub = (text: string): string =>
    text.replace(/\bfld_[a-z0-9_]+\b/gi, (id) => (known.has(id) ? id : 'field'));

  const details = error.details;
  let scrubbedDetails: Record<string, unknown> | undefined;
  if (details && typeof details === 'object') {
    try {
      scrubbedDetails = JSON.parse(scrub(JSON.stringify(details))) as Record<string, unknown>;
    } catch {
      scrubbedDetails = undefined;
    }
  }
  throw new PlatformError(error.code, scrub(error.message), {
    ...(scrubbedDetails ? { details: scrubbedDetails } : {}),
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    cause: error,
  });
}

function expandAdaptedSelect(
  adapter: AdapterIR,
  consumerTableId: string,
  query: Query,
  allowedPhysical: FieldSet,
): Query {
  if (query.op !== 'findById' && query.op !== 'findMany') return query;
  if (query.select !== undefined && query.select.length > 0) return query;
  const fields = consumerFieldsAllowed(adapter, consumerTableId, allowedPhysical);
  return {
    ...query,
    select: fields.map((id) => fieldIdSchema.parse(id)),
  };
}

/** Ensure physical select includes every column needed to translate the consumer projection. */
function ensurePhysicalSelectForTranslation(
  adapter: AdapterIR,
  consumerTableId: string,
  physicalQuery: Query,
  consumerSelect: readonly string[] | undefined,
): Query {
  if (physicalQuery.op !== 'findById' && physicalQuery.op !== 'findMany') return physicalQuery;
  const table = adapter.tables.find((t) => t.consumerTableId === consumerTableId);
  if (!table) return physicalQuery;
  const want =
    consumerSelect === undefined || consumerSelect.length === 0
      ? table.fields
      : table.fields.filter((f) => consumerSelect.includes(f.consumerFieldId));
  const ids = new Set<string>();
  for (const entry of want) {
    for (const pid of physicalFieldsOf(entry.mapping)) ids.add(pid);
  }
  // Also keep any fields the rewrite already selected (e.g. order-by keys via executor).
  if (physicalQuery.select) {
    for (const s of physicalQuery.select) ids.add(s);
  }
  return {
    ...physicalQuery,
    select: [...ids].map((id) => fieldIdSchema.parse(id)),
  };
}

function cacheKey(consumerDigest: string, physicalDigest: string, mappingsDigest: string): string {
  return `${consumerDigest}\0${physicalDigest}\0${mappingsDigest}`;
}

export function createDataGateway(options: {
  db: DatabaseSync;
  manager: BusinessDatabaseManager;
  policy: PolicyService;
  adapters: AdapterStore;
}): DataGateway {
  const { db, manager, policy, adapters } = options;
  const derivedCache = new Map<string, AdapterIR>();

  async function loadAdapter(
    schemaId: string,
    consumerVersion: string,
    physicalVersion: string,
    consumerIR: SchemaIR,
    physicalIR: SchemaIR,
    consumerDigest: string,
    physicalDigest: string,
  ): Promise<AdapterIR> {
    const stored = await adapters.get(schemaId, consumerVersion, physicalVersion);
    const mappings = stored?.mappings ?? EMPTY_MAPPINGS;
    const mappingsDigest =
      stored?.digest ?? (await adapters.mappingsDigest(schemaId, consumerVersion, physicalVersion));
    const key = cacheKey(consumerDigest, physicalDigest, mappingsDigest);
    const hit = derivedCache.get(key);
    if (hit) return hit;

    const derived =
      mappings.fields.length > 0
        ? deriveAdapter(consumerIR, physicalIR, { mappings })
        : deriveAdapter(consumerIR, physicalIR);
    if (!derived.adapter || derived.requiredMappings.length > 0) {
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        `Schema version translation requires explicit mappings: ${formatRequiredMappings(derived.requiredMappings) || 'unresolved'}`,
        {
          details: {
            requiredMappings: derived.requiredMappings.slice(0, 20),
            diagnostics: derived.diagnostics.slice(0, 10),
          },
        },
      );
    }
    derivedCache.set(key, derived.adapter);
    return derived.adapter;
  }

  return {
    async execute(actor, request) {
      // 1. structure only
      const structural = querySchema.safeParse(request.query);
      if (!structural.success) {
        throw new PlatformError('VALIDATION_FAILED', 'Invalid query', {
          details: {
            issues: structural.error.issues
              .slice(0, 10)
              .map((i) => ({ path: i.path.join('.'), message: i.message })),
          },
        });
      }
      const query = structural.data;
      const items: Query[] = query.op === 'batch' ? query.items : [query];
      const tables = new Set(items.map((i) => ('table' in i ? i.table : '')));
      if (tables.size !== 1 || tables.has('')) {
        throw new PlatformError(
          'CAPABILITY_UNAVAILABLE',
          'The gateway executes one table per request (batches must target a single table)',
        );
      }
      const tableId = [...tables][0]!;
      const alias = request.database;
      const resource = `db/${alias}/table/${tableId}`;

      if (request.consumerVersion !== undefined && !isValidVersion(request.consumerVersion)) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          'consumerVersion must be an exact semver string',
        );
      }

      // 2. policy per distinct operation, before any schema/database lookup
      const ops = new Set<Operation>(items.map((i) => operationFor(i.op)));
      const decisions = new Map<Operation, Decision>();
      for (const op of ops) {
        const decision = policy.decide(actor, resource, op);
        if (!decision.allow) throw denied();
        decisions.set(op, decision);
      }
      const { fields: allowedFields, rowFilter } = merge([...decisions.values()]);

      const consumerVersionOpt = request.consumerVersion;
      // When a distinct consumerVersion is requested we authorize on physical fields
      // after rewrite. Otherwise field checks stay before lookup (no existence probing).
      const maybeAdapt = consumerVersionOpt !== undefined && consumerVersionOpt.length > 0;

      if (!maybeAdapt) {
        const referenced = collectRootFieldRefs(query);
        if (allowedFields !== 'all') {
          const allowed = new Set(allowedFields);
          if (referenced.some((f) => !allowed.has(f))) throw denied();
        }
      }

      // Only now does the caller learn whether the database/schema exist.
      const logical = getLogicalDatabase(db, alias);
      if (!logical || logical.status !== 'active') {
        throw new PlatformError('NOT_FOUND', 'Unknown database');
      }
      const deployment = getActiveDeployment(db, alias, request.schemaId);
      if (!deployment)
        throw new PlatformError('NOT_FOUND', 'Schema is not deployed to this database');
      const version = getSchemaVersion(db, deployment.schemaId, deployment.version);
      if (!version) throw new PlatformError('INTERNAL', 'Deployed schema definition is missing');
      const physical = derivePhysicalSchema(version.definition, deployment.physicalGeneration);
      const physicalVersion = deployment.version;
      const schemaViewWithRefs = schemaIrToSchemaView(version.definition);

      const consumerVersion = consumerVersionOpt;
      const adapting =
        consumerVersion !== undefined &&
        consumerVersion.length > 0 &&
        consumerVersion !== physicalVersion;

      if (!adapting) {
        // Same-version (or omitted) path — identical to pre-adaptation behaviour.
        // If consumerVersion was supplied but matched deployed, run the deferred field check.
        if (maybeAdapt) {
          const referenced = collectRootFieldRefs(query);
          if (allowedFields !== 'all') {
            const allowed = new Set(allowedFields);
            if (referenced.some((f) => !allowed.has(f))) throw denied();
          }
        }

        assertSafeDeleteForCrossDbRefs(schemaViewWithRefs, tableId, query.op);

        if (query.op === 'resolveRefs') {
          const result = await executeResolveRefs({
            controlDb: db,
            manager,
            policy,
            actor,
            databaseAlias: alias,
            schemaIr: version.definition,
            physical,
            query,
            predicateContext: { userId: actor.userId },
          });
          return { result };
        }

        const includes: readonly Include[] | undefined =
          query.op === 'findById' || query.op === 'findMany' ? query.include : undefined;

        let effective: Query = query;
        if (
          allowedFields !== 'all' &&
          (query.op === 'findById' || query.op === 'findMany') &&
          (query.select === undefined || query.select.length === 0)
        ) {
          const table = physical.tables[tableId];
          const allowed = new Set(allowedFields);
          const select = (table?.fieldOrder ?? [])
            .filter((id) => allowed.has(id))
            .map((id) => fieldIdSchema.parse(id));
          effective = { ...query, select };
        }

        // Validate against IR view (includes relationship metadata), then strip includes for SQL.
        const checked = validateQuery(effective, { schemaView: schemaViewWithRefs });
        if (!checked.ok) {
          throw new PlatformError('VALIDATION_FAILED', 'Query does not match the schema', {
            details: { diagnostics: checked.diagnostics.slice(0, 10) },
          });
        }

        const rootQuery = prepareRootQuery(
          physical,
          schemaViewWithRefs,
          checked.query,
          allowedFields,
        );
        const rootContext = {
          ...(rowFilter === null ? {} : { rowFilter }),
          predicateContext: { userId: actor.userId },
          allowedFields,
        };
        let result = await executeQuery(manager, alias, physical, rootQuery, rootContext);

        if (includes && includes.length > 0) {
          result = await nestIncludesOnResult({
            controlDb: db,
            manager,
            policy,
            actor,
            databaseAlias: alias,
            physical,
            schemaIr: version.definition,
            sourceTableId: tableId,
            result,
            includes,
            rootContext,
          });
        }

        if (query.op === 'findById' || query.op === 'findMany' || READ_OPS.has(query.op)) {
          return { result };
        }
        const readDecision = policy.decide(actor, resource, 'read');
        return {
          result: project(result, readDecision.allow ? readDecision.fields : undefined),
        };
      }

      // --- Version translation path (consumerVersion ≠ deployed) ---
      const consumerPublished = getSchemaVersion(db, request.schemaId, consumerVersion!);
      if (!consumerPublished || consumerPublished.status !== 'published') {
        throw new PlatformError('NOT_FOUND', 'Unknown consumer schema version');
      }

      let adapter: AdapterIR;
      try {
        adapter = await loadAdapter(
          request.schemaId,
          consumerVersion!,
          physicalVersion,
          consumerPublished.definition,
          version.definition,
          consumerPublished.digest,
          version.digest,
        );
      } catch (error) {
        if (error instanceof PlatformError) throw error;
        throw error;
      }

      const consumerSelect =
        query.op === 'findById' || query.op === 'findMany' ? query.select : undefined;

      const consumerEffective = expandAdaptedSelect(adapter, tableId, query, allowedFields);

      let physicalQuery: Query;
      try {
        physicalQuery = resolveQuery(adapter, consumerEffective, {
          consumerSchema: consumerPublished.definition,
          physicalSchema: version.definition,
        });
        physicalQuery = ensurePhysicalSelectForTranslation(
          adapter,
          tableId,
          physicalQuery,
          consumerEffective.op === 'findById' || consumerEffective.op === 'findMany'
            ? consumerEffective.select
            : consumerSelect,
        );
      } catch (error) {
        sanitizeAdaptedError(error, adapter, tableId);
      }

      try {
        authorizeAdapted({
          adapter,
          consumerTableId: tableId,
          rewrittenQuery: physicalQuery,
          allowedPhysicalFields: allowedFields,
        });
      } catch (error) {
        sanitizeAdaptedError(error, adapter, tableId);
      }

      const checked = validateQuery(physicalQuery, { schemaView: physicalToSchemaView(physical) });
      if (!checked.ok) {
        try {
          throw new PlatformError('VALIDATION_FAILED', 'Query does not match the schema', {
            details: { diagnostics: checked.diagnostics.slice(0, 10) },
          });
        } catch (error) {
          sanitizeAdaptedError(error, adapter, tableId);
        }
      }

      let result: ExecuteQueryResult;
      try {
        result = await executeQuery(manager, alias, physical, checked.query, {
          ...(rowFilter === null ? {} : { rowFilter }),
          predicateContext: { userId: actor.userId },
          allowedFields,
        });
      } catch (error) {
        sanitizeAdaptedError(error, adapter, tableId);
      }

      const readDecision = policy.decide(actor, resource, 'read');
      const readFieldsForWrite = READ_OPS.has(query.op)
        ? undefined
        : readDecision.allow
          ? readDecision.fields
          : undefined;

      let translated: ExecuteQueryResult;
      try {
        translated = translateResult(
          adapter,
          physical,
          tableId,
          result,
          allowedFields,
          consumerSelect,
          readFieldsForWrite,
        );
      } catch (error) {
        sanitizeAdaptedError(error, adapter, tableId);
      }

      return {
        result: translated,
        adapted: { consumerVersion: consumerVersion!, physicalVersion },
      };
    },
  };
}
