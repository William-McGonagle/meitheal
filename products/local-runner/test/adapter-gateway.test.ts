import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { f, lit, q } from '@meitheal/query';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';
import { httpCall, type Json } from './http-helpers.js';

/**
 * End-to-end gateway tests for schema version translation (spec 05.03 / 05.04 / 05.08).
 *
 * Fixture stable IDs match `@meitheal/compatibility` test/fixture.ts:
 *   v1 customer {id, name, active:boolean}
 *   v2 customer {id, companyName, status:enum, industry?:text}
 * Known limitation (documented on the gateway): explicit old-client active=false on a
 * 'suspended' row writes 'inactive'.
 */

const T = 'tbl_customer';
const [ID, NAME, ACTIVE, STATUS, INDUSTRY] = [
  'fld_id',
  'fld_name',
  'fld_active',
  'fld_status',
  'fld_industry',
] as const;

const SCHEMA_ID = 'crm.customers';
const V1 = '1.0.0';
const V2 = '2.0.0';

const schemaV1 = canonicalizeSchema(
  defineSchema({
    id: SCHEMA_ID,
    version: V1,
    tables: {
      customers: table('customers', {
        id: T,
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

const schemaV2 = canonicalizeSchema(
  defineSchema({
    id: SCHEMA_ID,
    version: V2,
    tables: {
      customers: table('customers', {
        id: T,
        primaryKey: [ID],
        fields: {
          id: t.uuid({ id: ID }).unique().default('uuid'),
          companyName: t.text({ id: NAME }),
          status: t.enum({
            id: STATUS,
            values: ['active', 'inactive', 'suspended'],
          }),
          industry: t.text({ id: INDUSTRY }).nullable(),
        },
      }),
    },
  }),
);

const activeStatusMappings = {
  fields: [
    {
      consumerTableId: T,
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

const UUIDS = {
  a: '00000000-0000-4000-8000-000000000001',
  b: '00000000-0000-4000-8000-000000000002',
  c: '00000000-0000-4000-8000-000000000003',
  d: '00000000-0000-4000-8000-000000000004',
  e: '00000000-0000-4000-8000-000000000005',
} as const;

let dir: string;
let runner: RunningRunner;
let key: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'adapter-gw-'));
  const root = join(dir, 'ws');
  initWorkspace(root);
  const shell = join(dir, 'shell');
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<title>s</title>');
  runner = await startRunner({ root, shutdownGraceMs: 300, testMode: true, shellDir: shell });
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  expect((await admin('POST', '/_admin/databases', { alias: 'crm' })).status).toBe(201);
  expect((await admin('POST', '/_admin/schemas/publish', { definition: schemaV1 })).status).toBe(
    201,
  );
  expect((await admin('POST', '/_admin/schemas/publish', { definition: schemaV2 })).status).toBe(
    201,
  );
  const dep = await admin('POST', '/_admin/schemas/deploy', {
    database: 'crm',
    schemaId: SCHEMA_ID,
    version: V2,
  });
  expect(dep.status, JSON.stringify(dep.body)).toBe(201);
});

afterEach(async () => {
  await runner.stop('test-cleanup');
  rmSync(dir, { recursive: true, force: true });
});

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
    userId: ex.body.data.userId,
    cookie: (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!,
    csrf: login.body.data.csrfToken,
  };
}

async function persona(role: string): Promise<Session> {
  const user = (await admin('POST', '/_admin/users', { displayName: `P ${role}`, role })).body.data
    .user;
  return sessionFor(user.id);
}

const run = (
  s: Session,
  query: unknown,
  opts: { consumerVersion?: string; database?: string; schemaId?: string } = {},
) =>
  httpCall(runner.port, 'POST', '/api/data/query', {
    headers: { cookie: s.cookie, origin: runner.url, 'x-csrf-token': s.csrf },
    body: {
      database: opts.database ?? 'crm',
      schemaId: opts.schemaId ?? SCHEMA_ID,
      query,
      ...(opts.consumerVersion !== undefined ? { consumerVersion: opts.consumerVersion } : {}),
    },
  });

const grant = (body: Json) => admin('POST', '/_admin/grants', body);

async function putMappings(): Promise<void> {
  const r = await admin('POST', '/_admin/adapters', {
    schemaId: SCHEMA_ID,
    fromVersion: V1,
    toVersion: V2,
    mappings: activeStatusMappings,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
}

function v2Create(
  id: string,
  companyName: string,
  status: 'active' | 'inactive' | 'suspended',
  industry: string | null = null,
) {
  return q.create(T, {
    [ID]: lit.uuid(id),
    [NAME]: lit.text(companyName),
    [STATUS]: lit.text(status),
    [INDUSTRY]: industry === null ? lit.null() : lit.text(industry),
  });
}

function v1Create(id: string, name: string, active: boolean) {
  return q.create(T, {
    [ID]: lit.uuid(id),
    [NAME]: lit.text(name),
    [ACTIVE]: lit.boolean(active),
  });
}

describe('adapter admin storage', () => {
  it('puts, lists and shows explicit mappings', async () => {
    await putMappings();
    const list = await admin('GET', `/_admin/adapters?schemaId=${encodeURIComponent(SCHEMA_ID)}`);
    expect(list.status).toBe(200);
    expect(list.body.data.adapters).toHaveLength(1);
    expect(list.body.data.adapters[0].fromVersion).toBe(V1);
    expect(list.body.data.adapters[0].toVersion).toBe(V2);

    const show = await admin(
      'GET',
      `/_admin/adapters?schemaId=${encodeURIComponent(SCHEMA_ID)}&fromVersion=${V1}&toVersion=${V2}`,
    );
    expect(show.status).toBe(200);
    expect(show.body.data.adapter.mappings.fields).toHaveLength(1);
    expect(show.body.data.adapter.mappings.fields[0].consumerFieldId).toBe(ACTIVE);

    const file = join(dir, 'ws', '.platform', 'adapters', SCHEMA_ID, `${V1}__${V2}.json`);
    expect(readFileSync(file, 'utf8')).toContain(ACTIVE);
  });

  it('rejects put when derivation still needs mappings', async () => {
    const r = await admin('POST', '/_admin/adapters', {
      schemaId: SCHEMA_ID,
      fromVersion: V1,
      toVersion: V2,
      mappings: { fields: [] },
    });
    expect(r.status).toBe(501);
    expect(r.body.error.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(JSON.stringify(r.body)).toContain(ACTIVE);
  });

  it('lists empty when nothing stored', async () => {
    const list = await admin('GET', '/_admin/adapters');
    expect(list.status).toBe(200);
    expect(list.body.data.adapters).toEqual([]);
  });
});

describe('unchanged behaviour without consumerVersion', () => {
  it('uses the deployed v2 contract when consumerVersion is omitted', async () => {
    const owner = await sessionFor();
    const created = await run(owner, v2Create(UUIDS.a, 'Acme', 'active', 'tech'));
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.data.adapted).toBeUndefined();
    const row = created.body.data.result.row;
    expect(row[NAME]).toBe('Acme');
    expect(row[STATUS]).toBe('active');
    expect(row[INDUSTRY]).toBe('tech');
    expect(row[ACTIVE]).toBeUndefined();
  });

  it('treats consumerVersion equal to deployed as non-adapted', async () => {
    const owner = await sessionFor();
    await putMappings();
    const created = await run(owner, v2Create(UUIDS.a, 'Acme', 'active'), {
      consumerVersion: V2,
    });
    expect(created.status).toBe(200);
    expect(created.body.data.adapted).toBeUndefined();
    expect(created.body.data.result.row[STATUS]).toBe('active');
  });
});

describe('05.08 fixture — old client against v2 physical', () => {
  beforeEach(async () => {
    await putMappings();
  });

  it('lists rows in consumer shape {id,name,active}', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'active', 'tech'));
    await run(owner, v2Create(UUIDS.b, 'Beta', 'inactive', null));
    await run(owner, v2Create(UUIDS.c, 'Gamma', 'suspended', 'ops'));

    const list = await run(owner, q.findMany(T), { consumerVersion: V1 });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.adapted).toEqual({ consumerVersion: V1, physicalVersion: V2 });
    const rows = list.body.data.result.rows as Json[];
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual([ACTIVE, ID, NAME, '_platform_rev'].sort());
      expect(row[STATUS]).toBeUndefined();
      expect(row[INDUSTRY]).toBeUndefined();
    }
    const byId = Object.fromEntries(rows.map((r) => [r[ID], r]));
    expect(byId[UUIDS.a][ACTIVE]).toBe(true);
    expect(byId[UUIDS.b][ACTIVE]).toBe(false);
    expect(byId[UUIDS.c][ACTIVE]).toBe(false); // suspended → false
  });

  it('filters active=true as status in (active)', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'active'));
    await run(owner, v2Create(UUIDS.b, 'Beta', 'inactive'));
    await run(owner, v2Create(UUIDS.c, 'Gamma', 'suspended'));

    const list = await run(owner, q.findMany(T, { filter: f.eq(ACTIVE, lit.boolean(true)) }), {
      consumerVersion: V1,
    });
    expect(list.status).toBe(200);
    expect(list.body.data.result.rows).toHaveLength(1);
    expect(list.body.data.result.rows[0][NAME]).toBe('Acme');
  });

  it('filters active=false to include inactive and suspended', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'active'));
    await run(owner, v2Create(UUIDS.b, 'Beta', 'inactive'));
    await run(owner, v2Create(UUIDS.c, 'Gamma', 'suspended'));

    const list = await run(owner, q.findMany(T, { filter: f.eq(ACTIVE, lit.boolean(false)) }), {
      consumerVersion: V1,
    });
    expect(list.status).toBe(200);
    const names = (list.body.data.result.rows as Json[]).map((r) => r[NAME]).sort();
    expect(names).toEqual(['Beta', 'Gamma']);
  });

  it('sorts by name through the rename', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Zed', 'active'));
    await run(owner, v2Create(UUIDS.b, 'Ada', 'active'));

    const list = await run(owner, q.findMany(T, { orderBy: [{ field: NAME, direction: 'asc' }] }), {
      consumerVersion: V1,
    });
    expect(list.status).toBe(200);
    expect(list.body.data.result.rows.map((r: Json) => r[NAME])).toEqual(['Ada', 'Zed']);
  });

  it('creates with industry NULL and status set from active', async () => {
    const owner = await sessionFor();
    const created = await run(owner, v1Create(UUIDS.a, 'Acme', true), { consumerVersion: V1 });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.data.adapted).toEqual({ consumerVersion: V1, physicalVersion: V2 });
    expect(created.body.data.result.row[ACTIVE]).toBe(true);
    expect(created.body.data.result.row[NAME]).toBe('Acme');

    const v2read = await run(owner, q.findById(T, lit.uuid(UUIDS.a)));
    expect(v2read.body.data.result.row[STATUS]).toBe('active');
    expect(v2read.body.data.result.row[INDUSTRY]).toBeNull();
  });

  it('updates name only without touching status or industry', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'suspended', 'tech'));

    const upd = await run(
      owner,
      q.update(T, lit.uuid(UUIDS.a), { [NAME]: lit.text('Acme Corp') }, { expectedRevision: '1' }),
      { consumerVersion: V1 },
    );
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.data.result.row[NAME]).toBe('Acme Corp');
    expect(upd.body.data.result.row[ACTIVE]).toBe(false);

    const v2read = await run(owner, q.findById(T, lit.uuid(UUIDS.a)));
    expect(v2read.body.data.result.row[STATUS]).toBe('suspended');
    expect(v2read.body.data.result.row[INDUSTRY]).toBe('tech');
    expect(v2read.body.data.result.row[NAME]).toBe('Acme Corp');
  });

  it('updates active and maps to status', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'inactive', 'tech'));

    const upd = await run(
      owner,
      q.update(T, lit.uuid(UUIDS.a), { [ACTIVE]: lit.boolean(true) }, { expectedRevision: '1' }),
      { consumerVersion: V1 },
    );
    expect(upd.status).toBe(200);
    expect(upd.body.data.result.row[ACTIVE]).toBe(true);

    const v2read = await run(owner, q.findById(T, lit.uuid(UUIDS.a)));
    expect(v2read.body.data.result.row[STATUS]).toBe('active');
    expect(v2read.body.data.result.row[INDUSTRY]).toBe('tech');
  });

  it('whole-record read-modify-write preserves industry', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'active', 'aerospace'));

    const got = await run(owner, q.findById(T, lit.uuid(UUIDS.a)), { consumerVersion: V1 });
    const row = got.body.data.result.row;
    const rmw = await run(
      owner,
      q.update(
        T,
        lit.uuid(UUIDS.a),
        {
          [NAME]: lit.text(String(row[NAME]) + ' Inc'),
          [ACTIVE]: lit.boolean(Boolean(row[ACTIVE])),
        },
        { expectedRevision: String(row._platform_rev) },
      ),
      { consumerVersion: V1 },
    );
    expect(rmw.status, JSON.stringify(rmw.body)).toBe(200);

    const v2read = await run(owner, q.findById(T, lit.uuid(UUIDS.a)));
    expect(v2read.body.data.result.row[INDUSTRY]).toBe('aerospace');
    expect(v2read.body.data.result.row[NAME]).toBe('Acme Inc');
  });

  it('stale expectedRevision yields 409 CONFLICT', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'active'));
    const stale = await run(
      owner,
      q.update(T, lit.uuid(UUIDS.a), { [NAME]: lit.text('X') }, { expectedRevision: '99' }),
      { consumerVersion: V1 },
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('CONFLICT');
  });

  it('idempotency key still works through adaptation', async () => {
    const owner = await sessionFor();
    const keyIdem = 'idem-adapter-1';
    const first = await run(
      owner,
      { ...v1Create(UUIDS.a, 'Acme', true), idempotencyKey: keyIdem },
      { consumerVersion: V1 },
    );
    expect(first.status).toBe(200);
    const second = await run(
      owner,
      { ...v1Create(UUIDS.a, 'Acme', true), idempotencyKey: keyIdem },
      { consumerVersion: V1 },
    );
    expect(second.status).toBe(200);
    expect(second.body.data.result.row[ID]).toBe(UUIDS.a);
    expect((await run(owner, q.count(T))).body.data.result.count).toBe(1);
  });

  it('paginates with opaque cursors across adapted reads', async () => {
    const owner = await sessionFor();
    for (const [id, name] of [
      [UUIDS.a, 'A'],
      [UUIDS.b, 'B'],
      [UUIDS.c, 'C'],
    ] as const) {
      await run(owner, v2Create(id, name, 'active'));
    }
    const page1 = await run(
      owner,
      q.findMany(T, {
        orderBy: [{ field: NAME, direction: 'asc' }],
        limit: 2,
      }),
      { consumerVersion: V1 },
    );
    expect(page1.status).toBe(200);
    expect(page1.body.data.result.rows).toHaveLength(2);
    expect(page1.body.data.result.nextCursor).toBeDefined();

    const page2 = await run(
      owner,
      q.findMany(T, {
        orderBy: [{ field: NAME, direction: 'asc' }],
        limit: 2,
        cursor: page1.body.data.result.nextCursor,
      }),
      { consumerVersion: V1 },
    );
    expect(page2.status).toBe(200);
    expect(page2.body.data.result.rows).toHaveLength(1);
    expect(page2.body.data.result.rows[0][NAME]).toBe('C');
  });

  it('rejects a tampered adapted cursor with VALIDATION_FAILED', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'A', 'active'));
    await run(owner, v2Create(UUIDS.b, 'B', 'active'));
    const page1 = await run(
      owner,
      q.findMany(T, {
        orderBy: [{ field: NAME, direction: 'asc' }],
        limit: 1,
      }),
      { consumerVersion: V1 },
    );
    const cursor = String(page1.body.data.result.nextCursor);
    const tampered = `${cursor.slice(0, -4)}XXXX`;
    const bad = await run(
      owner,
      q.findMany(T, {
        orderBy: [{ field: NAME, direction: 'asc' }],
        limit: 1,
        cursor: tampered,
      }),
      { consumerVersion: V1 },
    );
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('counts through adapted filters', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'A', 'active'));
    await run(owner, v2Create(UUIDS.b, 'B', 'inactive'));
    const c = await run(owner, q.count(T, { filter: f.eq(ACTIVE, lit.boolean(true)) }), {
      consumerVersion: V1,
    });
    expect(c.status).toBe(200);
    expect(c.body.data.result.count).toBe(1);
    expect(c.body.data.adapted).toEqual({ consumerVersion: V1, physicalVersion: V2 });
  });

  it('findById returns consumer shape', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'active', 'tech'));
    const got = await run(owner, q.findById(T, lit.uuid(UUIDS.a)), { consumerVersion: V1 });
    expect(got.status).toBe(200);
    expect(got.body.data.result.row).toMatchObject({
      [ID]: UUIDS.a,
      [NAME]: 'Acme',
      [ACTIVE]: true,
    });
    expect(got.body.data.result.row[INDUSTRY]).toBeUndefined();
  });
});

describe('field authorization through the adapter', () => {
  beforeEach(async () => {
    await putMappings();
  });

  it('denies old-client select of active when physical status is excluded', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'active'));
    const dee = await persona('member');
    await grant({
      subjectKind: 'user',
      subjectId: dee.userId,
      resource: `db/crm/table/${T}`,
      operations: ['read'],
      fields: [ID, NAME],
    });

    const r = await run(dee, q.findMany(T, { select: [ACTIVE] }), { consumerVersion: V1 });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('PERMISSION_DENIED');
    expect(JSON.stringify(r.body)).not.toContain(STATUS);
  });

  it('denies filter and sort on active when status is denied', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'active'));
    const dee = await persona('developer');
    await grant({
      subjectKind: 'user',
      subjectId: dee.userId,
      resource: `db/crm/table/${T}`,
      operations: ['read'],
      fields: [ID, NAME],
    });

    for (const query of [
      q.findMany(T, { filter: f.eq(ACTIVE, lit.boolean(true)) }),
      q.findMany(T, { orderBy: [{ field: NAME, direction: 'asc' }], select: [ACTIVE] }),
    ]) {
      const r = await run(dee, query, { consumerVersion: V1 });
      expect(r.status, JSON.stringify(query)).toBe(403);
      expect(JSON.stringify(r.body)).not.toContain(STATUS);
    }
  });

  it('denies write of active when status is denied', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'active'));
    const dee = await persona('member');
    await grant({
      subjectKind: 'user',
      subjectId: dee.userId,
      resource: `db/crm/table/${T}`,
      operations: ['update', 'read'],
      fields: [ID, NAME],
    });

    const r = await run(dee, q.update(T, lit.uuid(UUIDS.a), { [ACTIVE]: lit.boolean(false) }), {
      consumerVersion: V1,
    });
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain(STATUS);
  });

  it('allows name-only update when status is denied', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'active', 'tech'));
    const dee = await persona('member');
    await grant({
      subjectKind: 'user',
      subjectId: dee.userId,
      resource: `db/crm/table/${T}`,
      operations: ['update', 'read'],
      fields: [ID, NAME],
    });

    const r = await run(dee, q.update(T, lit.uuid(UUIDS.a), { [NAME]: lit.text('Renamed') }), {
      consumerVersion: V1,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.result.row[NAME]).toBe('Renamed');
    expect(r.body.data.result.row[ACTIVE]).toBeUndefined();
  });

  it('implicit projection omits denied-lineage consumer fields', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'active'));
    const dee = await persona('member');
    await grant({
      subjectKind: 'user',
      subjectId: dee.userId,
      resource: `db/crm/table/${T}`,
      operations: ['read'],
      fields: [ID, NAME],
    });

    const r = await run(dee, q.findMany(T), { consumerVersion: V1 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(Object.keys(r.body.data.result.rows[0]).sort()).toEqual(
      [ID, NAME, '_platform_rev'].sort(),
    );
  });
});

describe('derivation failures and unknown consumerVersion', () => {
  it('unmapped derivation yields CAPABILITY_UNAVAILABLE naming the required mapping', async () => {
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'active'));
    const r = await run(owner, q.findMany(T), { consumerVersion: V1 });
    expect(r.status).toBe(501);
    expect(r.body.error.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(r.body.error.message).toMatch(/fld_active|required/i);
    expect(JSON.stringify(r.body.error.details?.requiredMappings ?? r.body)).toMatch(/fld_active/);
  });

  it('unknown consumerVersion is NOT_FOUND only after policy allows', async () => {
    const owner = await sessionFor();
    const r = await run(owner, q.findMany(T), { consumerVersion: '9.9.9' });
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('NOT_FOUND');

    const dee = await persona('member');
    const denied = await run(dee, q.findMany(T), { consumerVersion: '9.9.9' });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('PERMISSION_DENIED');
  });

  it('unknown consumerVersion with grant still does not probe before policy on ghost db', async () => {
    const dee = await persona('member');
    const ghost = await run(dee, q.findMany(T), {
      consumerVersion: '9.9.9',
      database: 'ghost',
    });
    expect(ghost.status).toBe(403);
  });

  it('rejects invalid consumerVersion before execution', async () => {
    const owner = await sessionFor();
    const r = await run(owner, q.findMany(T), { consumerVersion: 'not-a-semver' });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('known limitation: suspended write', () => {
  it('explicit active=false on suspended writes inactive', async () => {
    await putMappings();
    const owner = await sessionFor();
    await run(owner, v2Create(UUIDS.a, 'Acme', 'suspended', 'tech'));
    const upd = await run(
      owner,
      q.update(T, lit.uuid(UUIDS.a), { [ACTIVE]: lit.boolean(false) }, { expectedRevision: '1' }),
      { consumerVersion: V1 },
    );
    expect(upd.status).toBe(200);
    const v2read = await run(owner, q.findById(T, lit.uuid(UUIDS.a)));
    expect(v2read.body.data.result.row[STATUS]).toBe('inactive');
    expect(v2read.body.data.result.row[INDUSTRY]).toBe('tech');
  });
});
