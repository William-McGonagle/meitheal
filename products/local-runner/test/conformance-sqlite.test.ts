/**
 * Phase 06.07 — wire the portable data conformance suite against the real
 * SQLite + DataGateway subject.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import {
  runDataConformance,
  type ConformanceActor,
  type ConformanceQuery,
  type ConformanceResult,
  type DataAdapterUnderTest,
} from '@meitheal/conformance';
import { PlatformError } from '@meitheal/contracts';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';
import { httpCall } from './http-helpers.js';

const SCHEMA_ID = 'crm.rel';
const IDS = {
  org: 'tbl_org',
  orgId: 'fld_org_id',
  orgName: 'fld_org_name',
  customer: 'tbl_customer',
  customerId: 'fld_cust_id',
  customerName: 'fld_cust_name',
  customerOrgId: 'fld_cust_org',
  customerAmount: 'fld_amount',
  customerActive: 'fld_active',
  customerMeta: 'fld_meta',
  customerBig: 'fld_big',
  note: 'tbl_note',
  noteId: 'fld_note_id',
  noteBody: 'fld_note_body',
  noteCustomerId: 'fld_note_cust',
  ext: 'tbl_ext',
  extId: 'fld_ext_id',
  extLabel: 'fld_ext_label',
} as const;

const schemaIr = canonicalizeSchema(
  defineSchema({
    id: SCHEMA_ID,
    version: '1.0.0',
    tables: {
      orgs: table('orgs', {
        id: IDS.org,
        primaryKey: [IDS.orgId],
        fields: {
          id: t.text({ id: IDS.orgId }),
          name: t.text({ id: IDS.orgName }),
        },
      }),
      customers: table('customers', {
        id: IDS.customer,
        primaryKey: [IDS.customerId],
        fields: {
          id: t.text({ id: IDS.customerId }),
          name: t.text({ id: IDS.customerName }),
          orgId: t
            .text({ id: IDS.customerOrgId })
            .nullable()
            .references({ kind: 'same-db', tableId: IDS.org, onDelete: 'restrict' }),
          amount: t.decimal({ id: IDS.customerAmount, precision: 10, scale: 2 }).nullable(),
          active: t.boolean({ id: IDS.customerActive }),
          meta: t.json({ id: IDS.customerMeta }).nullable(),
          big: t.bigint({ id: IDS.customerBig }),
        },
      }),
      notes: table('notes', {
        id: IDS.note,
        primaryKey: [IDS.noteId],
        fields: {
          id: t.text({ id: IDS.noteId }),
          body: t.text({ id: IDS.noteBody }),
          customerId: t
            .text({ id: IDS.noteCustomerId })
            .references({ kind: 'same-db', tableId: IDS.customer, onDelete: 'restrict' }),
        },
      }),
    },
  }),
);

let dir: string;
let runner: RunningRunner;
let key: string;
let ownerSession: { cookie: string; csrf: string; userId: string };
let deniedUserId: string;
let limitedUserId: string;

const admin = (method: string, path: string, body?: unknown) =>
  httpCall(runner.port, method, path, { body, headers: { authorization: `Bearer ${key}` } });

async function sessionFor(as?: string) {
  const ex = await admin('POST', '/_admin/exchange', as ? { as } : {});
  const login = await httpCall(runner.port, 'POST', '/auth/exchange', {
    headers: { origin: runner.url },
    body: { code: ex.body.data.code },
  });
  return {
    userId: ex.body.data.userId as string,
    cookie: (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!,
    csrf: login.body.data.csrfToken as string,
  };
}

async function queryAs(
  session: { cookie: string; csrf: string },
  query: ConformanceQuery,
): Promise<{
  status: number;
  body: {
    data?: { result: ConformanceResult };
    error?: { code: string; message: string; name?: string };
  };
}> {
  return httpCall(runner.port, 'POST', '/api/data/query', {
    headers: {
      cookie: session.cookie,
      origin: runner.url,
      'x-csrf-token': session.csrf,
    },
    body: { database: 'crm', schemaId: SCHEMA_ID, query },
  }) as never;
}

async function wipeBusinessData(): Promise<void> {
  const s = ownerSession;
  // delete notes, customers, orgs in FK order via gateway
  const notes = await queryAs(s, { op: 'findMany', table: IDS.note, limit: 1000 });
  for (const row of notes.body.data?.result.kind === 'rows' ? notes.body.data.result.rows : []) {
    await queryAs(s, {
      op: 'delete',
      table: IDS.note,
      id: { type: 'text', value: String(row[IDS.noteId]) },
    });
  }
  const customers = await queryAs(s, { op: 'findMany', table: IDS.customer, limit: 1000 });
  for (const row of customers.body.data?.result.kind === 'rows'
    ? customers.body.data.result.rows
    : []) {
    await queryAs(s, {
      op: 'delete',
      table: IDS.customer,
      id: { type: 'text', value: String(row[IDS.customerId]) },
    });
  }
  const orgs = await queryAs(s, { op: 'findMany', table: IDS.org, limit: 1000 });
  for (const row of orgs.body.data?.result.kind === 'rows' ? orgs.body.data.result.rows : []) {
    await queryAs(s, {
      op: 'delete',
      table: IDS.org,
      id: { type: 'text', value: String(row[IDS.orgId]) },
    });
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'conf-sqlite-'));
  const root = join(dir, 'ws');
  initWorkspace(root);
  const shell = join(dir, 'shell');
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<title>s</title>');
  runner = await startRunner({ root, shutdownGraceMs: 300, testMode: true, shellDir: shell });
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();

  expectOk(await admin('POST', '/_admin/databases', { alias: 'crm' }));
  expectOk(await admin('POST', '/_admin/schemas/publish', { definition: schemaIr }));
  expectOk(
    await admin('POST', '/_admin/schemas/deploy', {
      database: 'crm',
      schemaId: SCHEMA_ID,
      version: '1.0.0',
    }),
  );

  ownerSession = await sessionFor();

  const denied = (await admin('POST', '/_admin/users', { displayName: 'Denied', role: 'member' }))
    .body.data.user;
  deniedUserId = denied.id;
  const limited = (await admin('POST', '/_admin/users', { displayName: 'Limited', role: 'member' }))
    .body.data.user;
  limitedUserId = limited.id;

  // Limited: customer read without amount/big/meta fields
  expectOk(
    await admin('POST', '/_admin/grants', {
      subjectKind: 'user',
      subjectId: limitedUserId,
      resource: `db/crm/table/${IDS.customer}`,
      operations: ['read'],
      fields: [IDS.customerId, IDS.customerName, IDS.customerOrgId, IDS.customerActive],
    }),
  );
}, 60_000);

afterAll(async () => {
  await runner?.stop('test-cleanup');
  rmSync(dir, { recursive: true, force: true });
});

function expectOk(res: { status: number; body: unknown }, label = ''): void {
  if (res.status >= 300) {
    throw new Error(`${label} HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  }
}

function createSubject(): DataAdapterUnderTest {
  const actors = {
    owner: { id: 'owner' } satisfies ConformanceActor,
    denied: { id: 'denied' } satisfies ConformanceActor,
    fieldLimited: { id: 'fieldLimited' } satisfies ConformanceActor,
  };

  async function sessionForActor(actor: ConformanceActor) {
    if (actor.id === 'owner') return ownerSession;
    if (actor.id === 'denied') return sessionFor(deniedUserId);
    if (actor.id === 'fieldLimited') return sessionFor(limitedUserId);
    throw new Error(`unknown actor ${actor.id}`);
  }

  async function execute(request: {
    database: string;
    schemaId: string;
    query: ConformanceQuery;
    actor: ConformanceActor;
  }): Promise<ConformanceResult> {
    const session = await sessionForActor(request.actor);
    const res = await queryAs(session, request.query);
    if (res.status >= 400) {
      const err = res.body.error;
      throw new PlatformError(
        (err?.code as never) ?? 'INTERNAL',
        err?.message ?? 'request failed',
        { details: { status: res.status, error: err } },
      );
    }
    return res.body.data!.result;
  }

  return {
    name: 'local-sqlite-gateway',
    databases: { primary: 'crm' },
    schemas: { primary: SCHEMA_ID },
    ids: { ...IDS },
    actors,
    execute,
    seed: async ({ query }) =>
      execute({ database: 'crm', schemaId: SCHEMA_ID, query, actor: actors.owner }),
    reset: async () => {
      await wipeBusinessData();
    },
  };
}

runDataConformance({
  name: 'sqlite-gateway',
  create: () => createSubject(),
});
