/**
 * PHASE 06 EXIT GATE — an SDK-style consumer reads and writes TWO real databases with permissions
 * and version translation, and no SQLite-specific syntax appears in app source.
 *
 * Two real consumer paths over one real runner:
 *  (A) an installed app (real compiler artifact, real child process) whose handler uses the GENERATED
 *      typed `create…Db(ctx, alias)` factories — friendly names, no stable ids, no SQL — against the
 *      `notes` and `crm` databases at once, under actor ∩ installation grants;
 *  (B) an SDK `createDbClient` consumer pinned to the OLD `crm.customers@1.0.0` contract talking to a
 *      database deployed at 2.0.0 through `/api/data/query` (adapter-based version translation).
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlatformError, type JsonValue } from '@meitheal/contracts';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { createAppRegistry, openControlDb } from '@meitheal/adapter-sqlite';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import {
  createDbClient,
  type DbTableClient,
  type DbTableMeta,
  type FunctionDbHandle,
} from '@meitheal/sdk';
import { startRunner, type RunningRunner } from '../src/index.js';
import { httpCall, type Json } from './http-helpers.js';
import {
  activateApp,
  buildFixtureArtifact,
  makeTmpDir,
  placeArtifact,
  writeAppProject,
} from './exec-helpers.js';

const NOTE_T = 'tbl_note';
const CUST_T = 'tbl_customer';
const [ID, NAME, ACTIVE, STATUS, INDUSTRY] = [
  'fld_id',
  'fld_name',
  'fld_active',
  'fld_status',
  'fld_industry',
] as const;

const UUID = {
  acme: '00000000-0000-4000-8000-000000000001',
  beta: '00000000-0000-4000-8000-000000000002',
  gamma: '00000000-0000-4000-8000-000000000003',
} as const;

const notesIr = canonicalizeSchema(
  defineSchema({
    id: 'notes.schema',
    version: '1.0.0',
    tables: {
      notes: table('notes', {
        id: NOTE_T,
        primaryKey: ['fld_note_id'],
        fields: { id: t.text({ id: 'fld_note_id' }), body: t.text({ id: 'fld_body' }) },
      }),
    },
  }),
);

const crmV1 = canonicalizeSchema(
  defineSchema({
    id: 'crm.customers',
    version: '1.0.0',
    tables: {
      customers: table('customers', {
        id: CUST_T,
        primaryKey: [ID],
        fields: {
          id: t.uuid({ id: ID }).unique().default('uuid'),
          name: t.text({ id: NAME }),
          active: t.boolean({ id: ACTIVE }),
        },
      }),
    },
  }),
);

const crmV2 = canonicalizeSchema(
  defineSchema({
    id: 'crm.customers',
    version: '2.0.0',
    tables: {
      customers: table('customers', {
        id: CUST_T,
        primaryKey: [ID],
        fields: {
          id: t.uuid({ id: ID }).unique().default('uuid'),
          companyName: t.text({ id: NAME }),
          status: t.enum({ id: STATUS, values: ['active', 'inactive', 'suspended'] }),
          industry: t.text({ id: INDUSTRY }).nullable(),
        },
      }),
    },
  }),
);

const adapterMappings = {
  fields: [
    {
      consumerTableId: CUST_T,
      consumerFieldId: ACTIVE,
      mapping: {
        kind: 'map' as const,
        physicalFieldId: STATUS,
        cases: [
          {
            from: { type: 'text' as const, value: 'active' },
            to: { type: 'boolean' as const, value: true },
          },
          {
            from: { type: 'text' as const, value: 'inactive' },
            to: { type: 'boolean' as const, value: false },
          },
        ],
        default: { type: 'boolean' as const, value: false },
      },
    },
  ],
};

// ---- the app (authored with friendly names only) -------------------------------------------------
const APP_TS = `import { z } from 'zod';
import { defineApp, defineFunction } from '@meitheal/manifest';
import { defineSchema, table, t } from '@meitheal/schema';

const notesSchema = defineSchema({
  id: 'notes.schema',
  version: '1.0.0',
  tables: {
    notes: table('notes', {
      id: 'tbl_note',
      primaryKey: ['fld_note_id'],
      fields: { id: t.text({ id: 'fld_note_id' }), body: t.text({ id: 'fld_body' }) },
    }),
  },
});

const crmSchema = defineSchema({
  id: 'crm.customers',
  version: '2.0.0',
  tables: {
    customers: table('customers', {
      id: 'tbl_customer',
      primaryKey: ['fld_id'],
      fields: {
        id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
        companyName: t.text({ id: 'fld_name' }),
        status: t.enum({ id: 'fld_status', values: ['active', 'inactive', 'suspended'] }),
        industry: t.text({ id: 'fld_industry' }).nullable(),
      },
    }),
  },
});

const writeBoth = defineFunction({
  id: 'gate.write',
  version: '1.0.0',
  input: z.object({ noteId: z.string(), customerId: z.string(), company: z.string() }),
  output: z.object({
    note: z.unknown(),
    customer: z.unknown(),
    activeCount: z.number(),
    names: z.array(z.string()),
  }),
  access: {
    grants: [
      { resource: 'db/notes/table/tbl_note', operations: ['create', 'read'] },
      { resource: 'db/crm/table/tbl_customer', operations: ['create', 'read'] },
    ],
  },
  requires: [{ id: 'db' }],
  handler: async () => ({ note: null, customer: null, activeCount: 0, names: [] }),
});

const legacy = defineFunction({
  id: 'gate.legacy',
  version: '1.0.0',
  input: z.object({}),
  output: z.object({ n: z.string() }),
  access: { grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['read'] }] },
  requires: [{ id: 'db' }],
  handler: async () => ({ n: '' }),
});

export const app = defineApp({
  id: 'gate-app',
  name: 'Gate App',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }],
  schemas: [notesSchema, crmSchema],
  functions: [writeBoth, legacy],
  grants: [
    { resource: 'db/notes/table/tbl_note', operations: ['create', 'read'] },
    { resource: 'db/crm/table/tbl_customer', operations: ['create', 'read'] },
    { resource: 'function/gate.write', operations: ['invoke'] },
    { resource: 'function/gate.legacy', operations: ['invoke'] },
  ],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`;

const BACKEND_TS = `import type { FunctionCtx } from '@meitheal/sdk';
import { createNotesSchemaDb } from './generated/platform/schemas/notes.schema.js';
import { createCrmCustomersDb } from './generated/platform/schemas/crm.customers.js';

export const handlers = {
  'gate.write': async (
    ctx: FunctionCtx,
    input: { noteId: string; customerId: string; company: string },
  ) => {
    const notes = createNotesSchemaDb(ctx, 'notes');
    const crm = createCrmCustomersDb(ctx, 'crm');

    await notes.notes.create({ id: input.noteId, body: 'hello from ' + input.company });
    await crm.customers.create({
      id: input.customerId,
      companyName: input.company,
      status: 'active',
    });

    const note = await notes.notes.findById(input.noteId);
    const customer = await crm.customers.findById(input.customerId);
    const active = await crm.customers.count({ where: { status: 'active' } });
    const page = await crm.customers.findMany({
      where: { status: 'active' },
      orderBy: [{ field: 'companyName', direction: 'asc' }],
      limit: 10,
    });
    return {
      note,
      customer,
      activeCount: active,
      names: page.rows.map((r) => r.companyName),
    };
  },
  'gate.legacy': async (ctx: FunctionCtx) => {
    // Pinned to an OLDER contract than the deployed one: the ctx.db path cannot translate versions.
    const n = await ctx.db('crm', 'crm.customers@1.0.0').execute({ op: 'count', table: 'tbl_customer' });
    return { n: JSON.stringify(n) };
  },
};
`;

// ---- harness -------------------------------------------------------------------------------------
let dir: string;
let root: string;
let runner: RunningRunner;
let key: string;
let appSourceDir: string;

const admin = (method: string, path: string, body?: unknown) =>
  httpCall(runner.port, method, path, { body, headers: { authorization: `Bearer ${key}` } });

interface Session {
  userId: string;
  cookie: string;
  csrf: string;
}
async function sessionFor(as?: string): Promise<Session> {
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
async function persona(name: string, role = 'member'): Promise<Session> {
  const user = (await admin('POST', '/_admin/users', { displayName: name, role })).body.data.user;
  return sessionFor(user.id as string);
}
const invoke = (contractId: string, input: JsonValue, as?: string) =>
  admin('POST', '/_admin/functions/invoke', { contractId, input, ...(as ? { as } : {}) });

/** A `FunctionDbHandle` over the browser data endpoint — the SDK client works on any handle. */
function httpHandle(
  s: Session,
  database: string,
  schemaId: string,
  consumerVersion?: string,
): FunctionDbHandle {
  return {
    async execute(query) {
      const res = await httpCall(runner.port, 'POST', '/api/data/query', {
        headers: { cookie: s.cookie, origin: runner.url, 'x-csrf-token': s.csrf },
        body: { database, schemaId, query, ...(consumerVersion ? { consumerVersion } : {}) },
      });
      if (res.status !== 200) throw PlatformError.fromWire(res.body.error);
      return res.body.data.result;
    },
    table() {
      throw new Error('typed clients go through execute()');
    },
  };
}

// Consumer metadata for the v1 (old) and v2 (deployed) customer contracts — what generated code embeds.
const customersV1: DbTableMeta = {
  tableId: CUST_T,
  primaryKey: ['id'],
  fields: {
    id: { id: ID, kind: 'uuid', nullable: false },
    name: { id: NAME, kind: 'text', nullable: false },
    active: { id: ACTIVE, kind: 'boolean', nullable: false },
  },
};
const customersV2: DbTableMeta = {
  tableId: CUST_T,
  primaryKey: ['id'],
  fields: {
    id: { id: ID, kind: 'uuid', nullable: false },
    companyName: { id: NAME, kind: 'text', nullable: false },
    status: { id: STATUS, kind: 'enum', nullable: false },
    industry: { id: INDUSTRY, kind: 'text', nullable: true },
  },
};
interface CustomerV1 {
  id: string;
  name: string;
  active: boolean;
}
interface CustomerV2 {
  id: string;
  companyName: string;
  status: 'active' | 'inactive' | 'suspended';
  industry: string | null;
}
type V1Db = {
  customers: DbTableClient<
    CustomerV1,
    Partial<CustomerV1>,
    Partial<CustomerV1>,
    Partial<CustomerV1>,
    string,
    keyof CustomerV1 & string
  >;
};
type V2Db = {
  customers: DbTableClient<
    CustomerV2,
    Partial<CustomerV2>,
    Partial<CustomerV2>,
    Partial<CustomerV2>,
    string,
    keyof CustomerV2 & string
  >;
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'p06-gate-'));
  const build = makeTmpDir('p06');
  appSourceDir = join(build, 'gate-app');
  writeAppProject(appSourceDir, { 'app.ts': APP_TS, 'backend.ts': BACKEND_TS });
  // Real compiler artifact: generated typed clients + strict typecheck + stale-generation check.
  const artifact = await buildFixtureArtifact(appSourceDir, {
    generateTypes: true,
    typecheck: true,
  });

  root = join(dir, 'ws');
  initWorkspace(root);
  const shell = join(dir, 'shell');
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<title>s</title>');
  const paths = workspacePaths(root);
  const { db } = openControlDb(paths.controlDb);
  placeArtifact(db, paths.artifactsDir, artifact.dir, artifact.digest);
  await activateApp({
    reg: createAppRegistry(db),
    manifest: artifact.manifest,
    artifactDigest: artifact.digest,
    approvedGrants: [
      { resource: 'db/notes/table/tbl_note', operations: ['create', 'read'] },
      { resource: 'db/crm/table/tbl_customer', operations: ['create', 'read'] },
      { resource: 'function/gate.write', operations: ['invoke'] },
      { resource: 'function/gate.legacy', operations: ['invoke'] },
    ],
  });
  db.close();

  runner = await startRunner({ root, shutdownGraceMs: 500, testMode: true, shellDir: shell });
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();

  for (const alias of ['notes', 'crm']) {
    expect((await admin('POST', '/_admin/databases', { alias })).status).toBe(201);
  }
  for (const definition of [notesIr, crmV1, crmV2]) {
    expect((await admin('POST', '/_admin/schemas/publish', { definition })).status).toBe(201);
  }
  for (const [database, schemaId, version] of [
    ['notes', 'notes.schema', '1.0.0'],
    ['crm', 'crm.customers', '2.0.0'],
  ] as const) {
    const dep = await admin('POST', '/_admin/schemas/deploy', { database, schemaId, version });
    expect(dep.status, JSON.stringify(dep.body)).toBe(201);
  }
  const adapter = await admin('POST', '/_admin/adapters', {
    schemaId: 'crm.customers',
    fromVersion: '1.0.0',
    toVersion: '2.0.0',
    mappings: adapterMappings,
  });
  expect(adapter.status, JSON.stringify(adapter.body)).toBe(201);
}, 240_000);

afterAll(async () => {
  if (runner) await runner.stop('test-cleanup');
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('phase 06 exit gate', () => {
  it('(A) an installed app reads/writes two databases with the generated typed ctx.db', async () => {
    const res = await invoke('gate.write', {
      noteId: 'n1',
      customerId: UUID.acme,
      company: 'Acme',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const out = res.body.data.output as Json;
    expect(out.note).toMatchObject({ id: 'n1', body: 'hello from Acme', _platformRev: 1 });
    expect(out.customer).toMatchObject({
      id: UUID.acme,
      companyName: 'Acme',
      status: 'active',
      industry: null,
      _platformRev: 1,
    });
    expect(out.activeCount).toBe(1);
    expect(out.names).toEqual(['Acme']);

    // The data really landed in two separate databases, readable through the gateway.
    const owner = await sessionFor();
    const notes = createDbClient<{
      notes: DbTableClient<
        { id: string; body: string },
        never,
        never,
        never,
        string,
        'id' | 'body'
      >;
    }>(httpHandle(owner, 'notes', 'notes.schema'), {
      notes: {
        tableId: NOTE_T,
        primaryKey: ['id'],
        fields: {
          id: { id: 'fld_note_id', kind: 'text', nullable: false },
          body: { id: 'fld_body', kind: 'text', nullable: false },
        },
      },
    });
    expect(await notes.notes.count()).toBe(1);
    const crm = createDbClient<V2Db>(httpHandle(owner, 'crm', 'crm.customers'), {
      customers: customersV2,
    });
    expect(await crm.customers.count()).toBe(1);
  }, 90_000);

  it('(A) data permissions: actor ∩ installation — a user without the crm grant is denied', async () => {
    const dee = await persona('Dee');
    for (const body of [
      { resource: 'function/gate.write', operations: ['invoke'] },
      { resource: 'db/notes/table/tbl_note', operations: ['create', 'read'] },
    ]) {
      expect(
        (
          await admin('POST', '/_admin/grants', {
            subjectKind: 'user',
            subjectId: dee.userId,
            ...body,
          })
        ).status,
      ).toBe(201);
    }
    const res = await invoke(
      'gate.write',
      { noteId: 'n2', customerId: UUID.beta, company: 'Beta' },
      dee.userId,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error.code).toBe('PERMISSION_DENIED');
    // Nothing reached crm. (Writes to two databases are NOT atomic; the note was allowed.)
    const owner = await sessionFor();
    const crm = createDbClient<V2Db>(httpHandle(owner, 'crm', 'crm.customers'), {
      customers: customersV2,
    });
    expect(await crm.customers.count({ where: { companyName: 'Beta' } })).toBe(0);
  }, 90_000);

  it('(B) an SDK consumer pinned to crm.customers@1.0.0 reads/writes the 2.0.0 database', async () => {
    const owner = await sessionFor();
    const v1 = createDbClient<V1Db>(httpHandle(owner, 'crm', 'crm.customers', '1.0.0'), {
      customers: customersV1,
    });
    const v2 = createDbClient<V2Db>(httpHandle(owner, 'crm', 'crm.customers'), {
      customers: customersV2,
    });

    // v1 sees the row the v2 app wrote, translated (status 'active' → active: true).
    const listed = await v1.customers.findMany({ orderBy: [{ field: 'name' }] });
    expect(listed.rows.map((r) => ({ id: r.id, name: r.name, active: r.active }))).toEqual([
      { id: UUID.acme, name: 'Acme', active: true },
    ]);

    // v1 write → v2 read.
    const made = await v1.customers.create({ id: UUID.beta, name: 'Beta', active: false });
    expect(made.row).toMatchObject({ id: UUID.beta, name: 'Beta', active: false });
    expect(await v2.customers.findById(UUID.beta)).toMatchObject({
      companyName: 'Beta',
      status: 'inactive',
      industry: null,
    });

    // Filters/sorts written against the OLD contract translate too.
    expect((await v1.customers.findMany({ where: { active: true } })).rows).toHaveLength(1);
    expect(await v1.customers.count({ where: { active: false } })).toBe(1);

    // v2 writes a field v1 does not know; a v1 name-only update must not erase it or change status.
    await v2.customers.update(UUID.acme, { industry: 'Rockets' });
    const renamed = await v1.customers.update(UUID.acme, { name: 'Acme Corp' });
    expect(renamed.row).toMatchObject({ name: 'Acme Corp', active: true });
    expect(await v2.customers.findById(UUID.acme)).toMatchObject({
      companyName: 'Acme Corp',
      status: 'active',
      industry: 'Rockets',
    });

    // Conditional update uses the revision the SDK decoded.
    const row = await v1.customers.findById(UUID.acme);
    await expect(
      v1.customers.update(UUID.acme, { name: 'Stale' }, { expectedRevision: 999 }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await v1.customers.update(
      UUID.acme,
      { name: 'Acme Inc' },
      { expectedRevision: row!._platformRev! },
    );
    expect((await v2.customers.findById(UUID.acme))?.companyName).toBe('Acme Inc');
  }, 60_000);

  it('(B) permissions hold through translation: denied physical lineage is refused, not dropped', async () => {
    const limited = await persona('Limited', 'viewer');
    expect(
      (
        await admin('POST', '/_admin/grants', {
          subjectKind: 'user',
          subjectId: limited.userId,
          resource: `db/crm/table/${CUST_T}`,
          operations: ['read'],
          fields: [ID, NAME], // not fld_status → consumer `active` has no readable lineage
        })
      ).status,
    ).toBe(201);
    const v1 = createDbClient<V1Db>(httpHandle(limited, 'crm', 'crm.customers', '1.0.0'), {
      customers: customersV1,
    });
    const visible = await v1.customers.findMany();
    expect(visible.rows.length).toBeGreaterThan(0);
    for (const r of visible.rows)
      expect(Object.keys(r).sort()).toEqual(['_platformRev', 'id', 'name'].sort());
    await expect(v1.customers.findMany({ select: ['active'] })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await expect(v1.customers.findMany({ where: { active: true } })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await expect(
      v1.customers.create({ id: UUID.gamma, name: 'G', active: true }),
    ).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });

    // No grant on the other database at all: identical denial, nothing learned.
    const notes = httpHandle(limited, 'notes', 'notes.schema');
    await expect(notes.execute({ op: 'count', table: NOTE_T })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  }, 60_000);

  it('(A) a ctx.db consumer pinned to an older contract fails CAPABILITY_UNAVAILABLE, never silently drifts', async () => {
    const res = await invoke('gate.legacy', {});
    expect(res.status, JSON.stringify(res.body)).toBe(501);
    expect(res.body.error.code).toBe('CAPABILITY_UNAVAILABLE');
  }, 60_000);

  it('app source contains no SQLite-specific syntax and the bundle never imports a SQL driver', () => {
    const sql =
      /\b(select\s+[\w*,\s]+\s+from|insert\s+into|update\s+\w+\s+set|delete\s+from|create\s+table|pragma\s|json_extract|rowid)\b|sqlite|\bdb\.(prepare|exec)\b/i;
    for (const file of ['app.ts', 'backend.ts']) {
      expect(readFileSync(join(appSourceDir, file), 'utf8'), file).not.toMatch(sql);
    }
    // Generated clients carry stable ids only; the compiled backend bundle has no driver import.
    const artifactDir = join(appSourceDir, '.platform', 'artifact');
    const bundles: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/backend.*\.m?js$/.test(e.name)) bundles.push(p);
      }
    };
    walk(artifactDir);
    expect(bundles.length).toBeGreaterThan(0);
    for (const b of bundles) {
      const text = readFileSync(b, 'utf8');
      expect(text).not.toMatch(/node:sqlite|better-sqlite3/);
      expect(text.length).toBeGreaterThan(200); // a real bundle, not an empty file
    }
  });
});
