import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { PlatformError, isValidVersion } from '@meitheal/contracts';
import {
  getActiveDeployment,
  getLogicalDatabase,
  getSchemaVersion,
  schemaIrToSchemaView,
  verifyCsrf,
} from '@meitheal/adapter-sqlite';
import {
  MAX_BATCH_SIZE,
  collectRootFieldRefs,
  planIncludes,
  querySchema,
  queryDigest,
  validateQuery,
  type Include,
  type Query,
  type WireLiteral,
} from '@meitheal/query';
import type { Decision, Operation } from '@meitheal/policy';
import { encodeDbValue, type DbFieldKind } from '@meitheal/sdk';
import type { FieldIR } from '@meitheal/schema';
import type { AuthRoutes } from '../auth/auth-routes.js';
import type { DataGateway } from './data-gateway.js';
import { findAliasForSchema } from './data-includes.js';
import { parse, readJsonBody, send, sendError } from '../runtime/http-util.js';
import type { Logger } from '../runtime/logger.js';
import type { PolicyActor, PolicyService } from '../auth/policy-service.js';

/**
 * Data tools (06.06): query diagnostics, export and import validation/commit.
 *
 * Everything here is a client of the SAME {@link DataGateway} and the SAME {@link PolicyService} as apps
 * and the record browser — no side door:
 *  - `explain` runs the gateway's checks in the gateway's order (structure → policy → lookup → schema
 *    validation → relationship hops) and stops before SQL. A request the gateway would refuse is refused
 *    with the identical error, so diagnostics can never be used to probe tables, fields or databases.
 *    The report names only what the caller supplied or may read; it never lists denied fields, physical
 *    names or SQL.
 *  - `export` is `findMany` pages through the gateway (policy- and field-limited), not a file dump.
 *  - `import` validates rows against the schema contract, then commits through the gateway as bounded
 *    `create` batches. Identity is the authenticated session; nothing in the body can choose it.
 */

const MAX_EXPORT_ROWS = 500;
const MAX_IMPORT_ROWS = 500;
const MAX_IMPORT_ISSUES = 50;
const MAX_TOOLS_BODY_BYTES = 1024 * 1024;

const database = z.string().min(1).max(64);
const schemaId = z.string().min(1).max(128);
const table = z.string().min(1).max(128);
const consumerVersion = z
  .string()
  .min(1)
  .max(64)
  .refine(isValidVersion, 'must be an exact semver string');

const explainBody = z
  .object({ database, schemaId, query: z.unknown(), consumerVersion: consumerVersion.optional() })
  .strict();

const exportBody = z
  .object({
    database,
    schemaId,
    table,
    consumerVersion: consumerVersion.optional(),
    filter: z.unknown().optional(),
    orderBy: z.unknown().optional(),
    select: z.unknown().optional(),
    limit: z.number().int().min(1).max(MAX_EXPORT_ROWS).optional(),
    cursor: z.string().min(1).max(2048).optional(),
  })
  .strict();

const importBody = z
  .object({
    database,
    schemaId,
    table,
    mode: z.enum(['validate', 'commit']),
    consumerVersion: consumerVersion.optional(),
    /** Optional retry key: row i is created with idempotency key `<importKey>:<i>`. */
    importKey: z
      .string()
      .regex(/^[A-Za-z0-9_.-]{1,100}$/)
      .optional(),
    rows: z.array(z.record(z.string(), z.unknown())).min(1).max(MAX_IMPORT_ROWS),
  })
  .strict();

function denied(): PlatformError {
  return new PlatformError('PERMISSION_DENIED', 'You do not have permission to do this');
}

type FieldSet = 'all' | readonly string[];

function operationFor(op: Query['op']): Operation {
  if (op === 'create' || op === 'update' || op === 'delete') return op;
  return 'read';
}

function includeTargetFields(include: Include): string[] {
  const out = new Set<string>();
  for (const f of include.select ?? []) out.add(f);
  for (const o of include.orderBy ?? []) out.add(o.field);
  const walk = (filter: Include['filter']): void => {
    if (!filter) return;
    if (filter.op === 'and' || filter.op === 'or') filter.args.forEach(walk);
    else if (filter.op === 'not') walk(filter.arg);
    else out.add(filter.field);
  };
  walk(include.filter);
  return [...out];
}

export interface ExplainReport {
  readonly operation: Query['op'];
  readonly database: string;
  readonly schemaId: string;
  readonly schemaVersion: string;
  readonly tableId: string;
  /** Digest of the validated query AST (stable across runs; no values are echoed). */
  readonly queryDigest: string;
  readonly adapter: { readonly kind: 'sqlite'; readonly translated: false };
  readonly access: {
    readonly operations: readonly Operation[];
    /** True when a policy limits which fields the caller may read/write. */
    readonly fieldRestricted: boolean;
    /** True when a row predicate scopes reads/writes for this caller. */
    readonly rowScoped: boolean;
  };
  readonly fields: { readonly referenced: readonly string[] };
  readonly includes: ReadonlyArray<{
    readonly reference: string;
    readonly direction: 'belongs-to' | 'has-many';
    readonly kind: 'same-db' | 'cross-db';
    readonly targetTable: string;
    readonly depth: number;
  }>;
  readonly pagination: { readonly limit: number | null; readonly cursor: boolean };
  readonly notes: readonly string[];
}

export interface DataTools {
  explain(actor: PolicyActor, request: ExplainRequest): Promise<ExplainReport>;
}

export interface ExplainRequest {
  database: string;
  schemaId: string;
  query: unknown;
  consumerVersion?: string | undefined;
}

export function createDataTools(options: { db: DatabaseSync; policy: PolicyService }): DataTools {
  const { db, policy } = options;

  return {
    async explain(actor, request) {
      // 1. structure only (same as the gateway)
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

      // 2. policy per distinct operation, BEFORE any schema/database lookup (no existence probing)
      const ops = [...new Set<Operation>(items.map((i) => operationFor(i.op)))];
      const decisions: Decision[] = [];
      for (const op of ops) {
        const decision = policy.decide(actor, resource, op);
        if (!decision.allow) throw denied();
        decisions.push(decision);
      }
      let allowed: FieldSet = 'all';
      let rowScoped = false;
      for (const d of decisions) {
        if (d.fields !== 'all') {
          allowed = allowed === 'all' ? d.fields : allowed.filter((f) => d.fields.includes(f));
        }
        if (d.rowFilter !== null) rowScoped = true;
      }

      // 3. field authorization on what the caller named (denied ≠ unknown: both are refused here)
      const referenced = collectRootFieldRefs(query);
      if (allowed !== 'all') {
        const set = new Set(allowed);
        if (referenced.some((f) => !set.has(f))) throw denied();
      }

      // Translated (consumerVersion ≠ deployed) diagnostics would have to re-derive the adapter and
      // authorize physical lineage; that is not built, so say so instead of guessing.
      const logical = getLogicalDatabase(db, alias);
      if (!logical || logical.status !== 'active') {
        throw new PlatformError('NOT_FOUND', 'Unknown database');
      }
      const deployment = getActiveDeployment(db, alias, request.schemaId);
      if (!deployment) {
        throw new PlatformError('NOT_FOUND', 'Schema is not deployed to this database');
      }
      if (request.consumerVersion !== undefined && request.consumerVersion !== deployment.version) {
        throw new PlatformError(
          'CAPABILITY_UNAVAILABLE',
          'Diagnostics for version-translated requests are not available',
          { details: { capability: 'data.explain.adapted' } },
        );
      }
      const version = getSchemaVersion(db, deployment.schemaId, deployment.version);
      if (!version) throw new PlatformError('INTERNAL', 'Deployed schema definition is missing');

      // 4. schema validation (identical diagnostics to execute)
      const view = schemaIrToSchemaView(version.definition);
      const checked = validateQuery(query, { schemaView: view });
      if (!checked.ok) {
        throw new PlatformError('VALIDATION_FAILED', 'Query does not match the schema', {
          details: { diagnostics: checked.diagnostics.slice(0, 10) },
        });
      }

      // 5. relationship hops: every hop is authorized exactly like the gateway does
      const rootIncludes: readonly Include[] | undefined =
        query.op === 'findById' || query.op === 'findMany' ? query.include : undefined;
      const hops: ExplainReport['includes'][number][] = [];
      for (const planned of planIncludes(view, tableId as never, rootIncludes)) {
        const { edge, include, depth } = planned;
        const targetAlias =
          edge.kind === 'cross-db' && edge.targetSchemaId !== undefined
            ? findAliasForSchema(db, edge.targetSchemaId)
            : alias;
        if (targetAlias === undefined) {
          throw new PlatformError('NOT_FOUND', 'cross-database reference target is not deployed');
        }
        const target = policy.decide(
          actor,
          `db/${targetAlias}/table/${edge.targetTableId}`,
          'read',
        );
        if (!target.allow) throw denied();
        const owner = policy.decide(actor, `db/${alias}/table/${edge.fkOwnerTableId}`, 'read');
        if (!owner.allow) throw denied();
        if (owner.fields !== 'all' && !owner.fields.includes(edge.fkFieldId)) throw denied();
        if (target.fields !== 'all') {
          const set = new Set(target.fields);
          if (includeTargetFields(include).some((f) => !set.has(f))) throw denied();
        }
        hops.push({
          reference: edge.reference,
          direction: edge.direction,
          kind: edge.kind === 'cross-db' ? 'cross-db' : 'same-db',
          targetTable: edge.targetTableId,
          depth,
        });
      }

      const notes: string[] = [
        'Reads are page-consistent per database; there is no cross-database snapshot.',
      ];
      if (hops.some((h) => h.kind === 'cross-db')) {
        notes.push('Cross-database hops are resolved with separate authorized batched lookups.');
      }
      if (query.op === 'batch') {
        notes.push(
          `Batch of ${query.items.length} writes runs in one transaction (≤ ${MAX_BATCH_SIZE}).`,
        );
      }

      return {
        operation: query.op,
        database: alias,
        schemaId: deployment.schemaId,
        schemaVersion: deployment.version,
        tableId,
        queryDigest: await queryDigest(query),
        adapter: { kind: 'sqlite', translated: false },
        access: { operations: ops, fieldRestricted: allowed !== 'all', rowScoped },
        fields: { referenced },
        includes: hops,
        pagination: {
          limit: query.op === 'findMany' ? (query.limit ?? null) : null,
          cursor: query.op === 'findMany' && query.cursor !== undefined,
        },
        notes,
      };
    },
  };
}

export interface DataToolsRoutesOptions {
  db: DatabaseSync;
  auth: AuthRoutes;
  gateway: DataGateway;
  policy: PolicyService;
  logger: Logger;
}

export interface DataToolsRoutes {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

interface ImportIssue {
  readonly row: number;
  readonly field?: string;
  readonly code: string;
  readonly message: string;
}

function fieldKind(field: FieldIR): DbFieldKind {
  return field.type.kind;
}

export function createDataToolsRoutes(options: DataToolsRoutesOptions): DataToolsRoutes {
  const { db, auth, gateway, policy, logger } = options;
  const tools = createDataTools({ db, policy });

  function audit(
    userId: string,
    action: string,
    resource: string,
    outcome: 'success' | 'denied' | 'failure',
    details: Record<string, unknown>,
  ): void {
    db.prepare(
      `INSERT INTO audit_records (at, actor_kind, actor_id, action, resource, outcome, correlation_id, details_json)
       VALUES (?, 'user', ?, ?, ?, ?, NULL, ?)`,
    ).run(
      new Date().toISOString(),
      userId,
      action,
      resource.slice(0, 256),
      outcome,
      JSON.stringify(details),
    );
  }

  function authenticate(req: IncomingMessage): PolicyActor {
    if (req.method !== 'POST') {
      throw new PlatformError('INVALID_REQUEST', 'Method not allowed');
    }
    const actor = auth.authenticate(req);
    const sessionToken = auth.sessionToken(req);
    if (!actor || !sessionToken) {
      throw new PlatformError('UNAUTHENTICATED', 'Authentication required');
    }
    auth.requireOwnOrigin(req);
    const csrf = req.headers['x-csrf-token'];
    if (!verifyCsrf(sessionToken, typeof csrf === 'string' ? csrf : undefined)) {
      throw new PlatformError('PERMISSION_DENIED', 'Missing or invalid CSRF token');
    }
    return { userId: actor.user.id, roles: actor.user.roles };
  }

  async function explain(actor: PolicyActor, req: IncomingMessage, res: ServerResponse) {
    const body = parse(explainBody, await readJsonBody(req, MAX_TOOLS_BODY_BYTES));
    const resource = `db/${body.database}`;
    try {
      const diagnostics = await tools.explain(actor, {
        database: body.database,
        schemaId: body.schemaId,
        query: body.query,
        ...(body.consumerVersion !== undefined ? { consumerVersion: body.consumerVersion } : {}),
      });
      audit(actor.userId, 'data.explain', resource, 'success', { op: diagnostics.operation });
      send(res, 200, { ok: true, data: { diagnostics } });
    } catch (error) {
      const code = error instanceof PlatformError ? error.code : 'INTERNAL';
      audit(
        actor.userId,
        'data.explain',
        resource,
        code === 'PERMISSION_DENIED' ? 'denied' : 'failure',
        {
          code,
        },
      );
      throw error;
    }
  }

  async function exportRows(actor: PolicyActor, req: IncomingMessage, res: ServerResponse) {
    const body = parse(exportBody, await readJsonBody(req, MAX_TOOLS_BODY_BYTES));
    const resource = `db/${body.database}/table/${body.table}`;
    const query: Record<string, unknown> = {
      op: 'findMany',
      table: body.table,
      limit: body.limit ?? 100,
    };
    for (const key of ['filter', 'orderBy', 'select', 'cursor'] as const) {
      if (body[key] !== undefined) query[key] = body[key];
    }
    try {
      const response = await gateway.execute(actor, {
        database: body.database,
        schemaId: body.schemaId,
        query,
        ...(body.consumerVersion !== undefined ? { consumerVersion: body.consumerVersion } : {}),
      });
      const result = response.result;
      if (result.kind !== 'rows') throw new PlatformError('INTERNAL', 'Unexpected export result');
      const rows = result.rows.map((row) => {
        const { _platform_rev: _rev, _include: _inc, ...plain } = row as Record<string, unknown>;
        return plain;
      });
      audit(actor.userId, 'data.export', resource, 'success', { rows: rows.length });
      send(res, 200, {
        ok: true,
        data: {
          export: {
            format: 'platform.data-export/v1',
            database: body.database,
            schemaId: body.schemaId,
            table: body.table,
            ...(response.adapted ? { adapted: response.adapted } : {}),
            exportedAt: new Date().toISOString(),
            rowCount: rows.length,
            complete: result.nextCursor === undefined,
            ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}),
            consistency: 'per-page (pages are not a cross-page snapshot)',
            rows,
          },
        },
      });
    } catch (error) {
      const code = error instanceof PlatformError ? error.code : 'INTERNAL';
      audit(
        actor.userId,
        'data.export',
        resource,
        code === 'PERMISSION_DENIED' ? 'denied' : 'failure',
        {
          code,
        },
      );
      throw error;
    }
  }

  async function importRows(actor: PolicyActor, req: IncomingMessage, res: ServerResponse) {
    const body = parse(importBody, await readJsonBody(req, MAX_TOOLS_BODY_BYTES));
    const resource = `db/${body.database}/table/${body.table}`;
    try {
      // Policy first, before any lookup: import is a `create` on the table.
      const decision = policy.decide(actor, resource, 'create');
      if (!decision.allow) throw denied();
      if (decision.fields !== 'all') {
        const allowed = new Set(decision.fields);
        for (const row of body.rows) {
          if (Object.keys(row).some((f) => !allowed.has(f))) throw denied();
        }
      }

      const logical = getLogicalDatabase(db, body.database);
      if (!logical || logical.status !== 'active') {
        throw new PlatformError('NOT_FOUND', 'Unknown database');
      }
      const deployment = getActiveDeployment(db, body.database, body.schemaId);
      if (!deployment) {
        throw new PlatformError('NOT_FOUND', 'Schema is not deployed to this database');
      }
      // Rows are shaped by the contract the client holds (consumerVersion) or the deployed one.
      let contract = getSchemaVersion(db, deployment.schemaId, deployment.version);
      if (body.consumerVersion !== undefined && body.consumerVersion !== deployment.version) {
        const published = getSchemaVersion(db, body.schemaId, body.consumerVersion);
        if (!published || published.status !== 'published') {
          throw new PlatformError('NOT_FOUND', 'Unknown consumer schema version');
        }
        contract = published;
      }
      if (!contract) throw new PlatformError('INTERNAL', 'Deployed schema definition is missing');

      const tableIr = contract.definition.tables.find((t) => t.id === body.table);
      if (!tableIr) {
        throw new PlatformError('VALIDATION_FAILED', 'Query does not match the schema', {
          details: {
            diagnostics: [{ path: 'table', code: 'UNKNOWN_TABLE', message: 'unknown table' }],
          },
        });
      }
      const byId = new Map(tableIr.fields.map((f) => [f.id, f]));
      const view = schemaIrToSchemaView(contract.definition);

      const issues: ImportIssue[] = [];
      let issueCount = 0;
      const addIssue = (issue: ImportIssue): void => {
        issueCount += 1;
        if (issues.length < MAX_IMPORT_ISSUES) issues.push(issue);
      };

      const creates: Query[] = [];
      body.rows.forEach((row, i) => {
        const data: Record<string, WireLiteral> = {};
        for (const [fieldId, value] of Object.entries(row)) {
          const field = byId.get(fieldId);
          if (!field) {
            addIssue({ row: i, field: fieldId, code: 'UNKNOWN_FIELD', message: 'unknown field' });
            continue;
          }
          if (
            value !== null &&
            field.type.kind === 'enum' &&
            !(typeof value === 'string' && field.type.values.includes(value))
          ) {
            addIssue({
              row: i,
              field: fieldId,
              code: 'INVALID_VALUE',
              message: 'not an allowed enum value',
            });
            continue;
          }
          try {
            data[fieldId] = encodeDbValue(
              { id: field.id, kind: fieldKind(field), nullable: field.nullable },
              value,
              fieldId,
            ) as WireLiteral;
          } catch (error) {
            addIssue({
              row: i,
              field: fieldId,
              code: 'INVALID_VALUE',
              message: error instanceof PlatformError ? error.message : 'invalid value',
            });
          }
        }
        for (const field of tableIr.fields) {
          if (!field.nullable && field.default === undefined && !(field.id in row)) {
            addIssue({
              row: i,
              field: field.id,
              code: 'MISSING_REQUIRED',
              message: 'required field is missing',
            });
          }
        }
        if (Object.keys(data).length === 0) {
          addIssue({ row: i, code: 'EMPTY_ROW', message: 'row sets no fields' });
          return;
        }
        creates.push({
          op: 'create',
          table: tableIr.id as never,
          data,
          ...(body.importKey !== undefined ? { idempotencyKey: `${body.importKey}:${i}` } : {}),
        });
      });

      // The query layer's own type/shape validation over every well-formed row.
      if (issueCount === 0) {
        creates.forEach((query, i) => {
          const checked = validateQuery(query, { schemaView: view });
          if (!checked.ok) {
            for (const d of checked.diagnostics.slice(0, 3)) {
              addIssue({ row: i, code: d.code, message: d.message });
            }
          }
        });
      }

      const notes = [
        'Unique, foreign-key and existing-id conflicts are evaluated when rows are committed.',
        `Commit runs ≤ ${MAX_BATCH_SIZE}-row atomic batches; it is not atomic across batches.`,
      ];

      if (body.mode === 'validate') {
        audit(actor.userId, 'data.import', resource, 'success', {
          mode: 'validate',
          rows: body.rows.length,
          issues: issueCount,
        });
        send(res, 200, {
          ok: true,
          data: {
            import: {
              mode: 'validate',
              rowCount: body.rows.length,
              valid: issueCount === 0,
              issueCount,
              issues,
              notes,
            },
          },
        });
        return;
      }

      if (issueCount > 0) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          'Import rows failed validation; nothing was written',
          {
            details: { issueCount, issues },
          },
        );
      }

      let committedBatches = 0;
      let committedRows = 0;
      for (let at = 0; at < creates.length; at += MAX_BATCH_SIZE) {
        const items = creates.slice(at, at + MAX_BATCH_SIZE);
        try {
          await gateway.execute(actor, {
            database: body.database,
            schemaId: body.schemaId,
            query: { op: 'batch', items },
            ...(body.consumerVersion !== undefined
              ? { consumerVersion: body.consumerVersion }
              : {}),
          });
        } catch (error) {
          if (error instanceof PlatformError) {
            throw new PlatformError(error.code, error.message, {
              details: {
                ...(error.details ?? {}),
                committedBatches,
                committedRows,
                failedBatch: committedBatches,
                failedRowRange: [at, at + items.length - 1],
              },
              retryable: error.retryable,
            });
          }
          throw error;
        }
        committedBatches += 1;
        committedRows += items.length;
      }
      audit(actor.userId, 'data.import', resource, 'success', {
        mode: 'commit',
        rows: committedRows,
        batches: committedBatches,
      });
      send(res, 200, {
        ok: true,
        data: {
          import: {
            mode: 'commit',
            rowCount: body.rows.length,
            committedRows,
            committedBatches,
            notes,
          },
        },
      });
    } catch (error) {
      const code = error instanceof PlatformError ? error.code : 'INTERNAL';
      audit(
        actor.userId,
        'data.import',
        resource,
        code === 'PERMISSION_DENIED' ? 'denied' : 'failure',
        {
          mode: body.mode,
          code,
        },
      );
      throw error;
    }
  }

  return {
    async handle(req, res, url) {
      const route =
        url.pathname === '/api/data/explain'
          ? explain
          : url.pathname === '/api/data/export'
            ? exportRows
            : url.pathname === '/api/data/import'
              ? importRows
              : undefined;
      if (!route) return false;
      try {
        const actor = authenticate(req);
        await route(actor, req, res);
        return true;
      } catch (error) {
        if (res.headersSent) return true;
        if (error instanceof PlatformError) {
          sendError(res, error);
          return true;
        }
        logger.log('error', 'http.unhandled', { message: (error as Error).message });
        sendError(res, new PlatformError('INTERNAL', 'Internal error'));
        return true;
      }
    },
  };
}
