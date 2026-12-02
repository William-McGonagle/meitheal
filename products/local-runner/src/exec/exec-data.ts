/**
 * Delegated data path for function `ctx.db`: same checks as the HTTP data gateway
 * (policy → schema → parameterized execute), but principal = TrustedCaller with
 * user ∩ installation intersection.
 *
 * Identity is taken only from the trusted dispatch context — never from child IPC args
 * beyond alias/schema/query payloads that are still policy-checked.
 */

import type { DatabaseSync } from 'node:sqlite';
import {
  PlatformError,
  type InstallationId,
  type ServicePrincipalId,
  type UserId,
} from '@meitheal/contracts';
import {
  createTrustedCaller,
  evaluate,
  type Decision,
  type Operation,
  type TrustedCaller,
} from '@meitheal/policy';
import {
  collectFieldRefs,
  fieldIdSchema,
  querySchema,
  validateQuery,
  type Query,
} from '@meitheal/query';
import {
  derivePhysicalSchema,
  executeQuery,
  getActiveDeployment,
  getLogicalDatabase,
  getSchemaVersion,
  listGrants,
  physicalToSchemaView,
  type BusinessDatabaseManager,
  type ExecuteQueryResult,
} from '@meitheal/adapter-sqlite';

const READ_OPS = new Set(['findById', 'findMany', 'count', 'aggregate']);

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

function merge(decisions: readonly Decision[]): { fields: FieldSet } {
  let fields: FieldSet = 'all';
  for (const d of decisions) {
    fields = intersectFields(fields, d.fields);
  }
  return { fields };
}

/**
 * Trusted-side principal. `userId` for session callers, `serviceId` for API-key callers; neither for
 * explicitly anonymous (`authMode: 'none'`) HTTP routes, which evaluate with installation grants only.
 */
export interface ExecDataPrincipal {
  readonly userId?: string;
  readonly serviceId?: string;
  readonly roles: readonly string[];
  readonly installationId: string;
}

export interface ExecDataBridge {
  execute(
    principal: ExecDataPrincipal,
    request: {
      database: string;
      schemaId: string;
      query: unknown;
      consumerVersion?: string;
    },
  ): Promise<ExecuteQueryResult>;
}

export function createExecDataBridge(options: {
  db: DatabaseSync;
  manager: BusinessDatabaseManager;
}): ExecDataBridge {
  const { db, manager } = options;

  return {
    async execute(principal, request) {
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

      let caller: TrustedCaller;
      try {
        caller = createTrustedCaller({
          ...(principal.userId !== undefined
            ? { userId: principal.userId as UserId, roleNames: [...principal.roles] }
            : {}),
          ...(principal.serviceId !== undefined
            ? { serviceId: principal.serviceId as ServicePrincipalId }
            : {}),
          installationId: principal.installationId as InstallationId,
        });
      } catch {
        throw denied();
      }

      const grants = listGrants(db);
      const now = new Date().toISOString();
      const ops = new Set<Operation>(items.map((i) => operationFor(i.op)));
      const decisions = new Map<Operation, Decision>();
      for (const op of ops) {
        const decision = evaluate({
          caller,
          request: { resource, operation: op },
          grants,
          now,
        });
        if (!decision.allow) throw denied();
        decisions.set(op, decision);
      }
      const { fields: allowedFields } = merge([...decisions.values()]);
      const rowFilter =
        [...decisions.values()].reduce(
          (acc: Decision['rowFilter'], d) => {
            if (acc === null) return d.rowFilter;
            if (d.rowFilter === null) return acc;
            return acc; // evaluate already ANDs across principals; per-op we take first non-null
          },
          null as Decision['rowFilter'],
        ) ?? null;

      const referenced = collectFieldRefs(query);
      if (allowedFields !== 'all') {
        const allowed = new Set(allowedFields);
        if (referenced.some((f) => !allowed.has(f))) throw denied();
      }

      const logical = getLogicalDatabase(db, alias);
      if (!logical || logical.status !== 'active') {
        throw new PlatformError('NOT_FOUND', 'Unknown database');
      }
      const deployment = getActiveDeployment(db, alias, request.schemaId);
      if (!deployment) {
        throw new PlatformError('NOT_FOUND', 'Schema is not deployed to this database');
      }
      if (
        request.consumerVersion !== undefined &&
        request.consumerVersion.length > 0 &&
        request.consumerVersion !== deployment.version
      ) {
        // Policy already passed above, so this reveals nothing the caller could not read.
        throw new PlatformError(
          'CAPABILITY_UNAVAILABLE',
          'Schema version translation via ctx.db is not available in this runtime path',
          { details: { capability: 'data.adapt' } },
        );
      }
      const version = getSchemaVersion(db, deployment.schemaId, deployment.version);
      if (!version) throw new PlatformError('INTERNAL', 'Deployed schema definition is missing');
      const physical = derivePhysicalSchema(version.definition, deployment.physicalGeneration);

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

      const checked = validateQuery(effective, { schemaView: physicalToSchemaView(physical) });
      if (!checked.ok) {
        throw new PlatformError('VALIDATION_FAILED', 'Query does not match the schema', {
          details: { diagnostics: checked.diagnostics.slice(0, 10) },
        });
      }

      return executeQuery(manager, alias, physical, checked.query, {
        ...(rowFilter === null ? {} : { rowFilter }),
        predicateContext: {
          ...(principal.userId !== undefined ? { userId: principal.userId } : {}),
          ...(principal.serviceId !== undefined ? { serviceId: principal.serviceId } : {}),
          installationId: principal.installationId,
        },
        allowedFields,
      });
    },
  };
}
