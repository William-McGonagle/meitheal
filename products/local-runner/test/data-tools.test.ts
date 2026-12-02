import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { f, lit, q, referenceIdSchema } from '@meitheal/query';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';
import { httpCall, type Json } from './http-helpers.js';

/**
 * 06.06 — query diagnostics (`/api/data/explain`), export (`/api/data/export`) and import
 * validate/commit (`/api/data/import`). Real runner, real SQLite, real policy: the tools are clients of
 * the same gateway as apps, so every refusal must match the gateway's.
 */

const SCHEMA = 'crm.tools';
const ORG = 'tbl_org';
const CUST = 'tbl_cust';
const [O_ID, O_NAME] = ['fld_oid', 'fld_oname'] as const;
const [C_ID, C_NAME, C_OWNER, C_SSN, C_ORG, C_AGE, C_BAL, C_STATUS] = [
  'fld_cid',
  'fld_cname',
  'fld_cowner',
  'fld_cssn',
  'fld_corg',
  'fld_cage',
  'fld_cbal',
  'fld_cstatus',
] as const;

const ir = canonicalizeSchema(
  defineSchema({
    id: SCHEMA,
    version: '1.0.0',
    tables: {
      orgs: table('orgs', {
        id: ORG,
        primaryKey: [O_ID],
        fields: { id: t.text({ id: O_ID }), name: t.text({ id: O_NAME }) },
      }),
      customers: table('customers', {
        id: CUST,
        primaryKey: [C_ID],
        fields: {
          id: t.text({ id: C_ID }),
          name: t.text({ id: C_NAME }),
          owner: t.text({ id: C_OWNER }),
          ssn: t.text({ id: C_SSN }).nullable(),
          orgId: t
            .text({ id: C_ORG })
            .nullable()
            .references({ kind: 'same-db', tableId: ORG, onDelete: 'restrict' }),
          age: t.integer({ id: C_AGE }).nullable(),
          balance: t.decimal({ id: C_BAL, precision: 10, scale: 2 }).nullable(),
          status: t.enum({ id: C_STATUS, values: ['new', 'vip'] }),
        },
      }),
    },
  }),
);

let dir: string;
let root: string;
let runner: RunningRunner;
let key: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'data-tools-'));
  root = join(dir, 'ws');
  initWorkspace(root);
  const shell = join(dir, 'shell');
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<title>s</title>');
  runner = await startRunner({ root, shutdownGraceMs: 300, testMode: true, shellDir: shell });
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  expect((await admin('POST', '/_admin/databases', { alias: 'crm' })).status).toBe(201);
  expect((await admin('POST', '/_admin/schemas/publish', { definition: ir })).status).toBe(201);
  const dep = await admin('POST', '/_admin/schemas/deploy', {
    database: 'crm',
    schemaId: SCHEMA,
    version: '1.0.0',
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
async function persona(role = 'member'): Promise<Session> {
  const user = (await admin('POST', '/_admin/users', { displayName: `P ${role}`, role })).body.data
    .user;
  return sessionFor(user.id);
}
const post = (s: Session, path: string, body: unknown) =>
  httpCall(runner.port, 'POST', path, {
    headers: { cookie: s.cookie, origin: runner.url, 'x-csrf-token': s.csrf },
    body,
  });
const run = (s: Session, query: unknown, database = 'crm', schemaId = SCHEMA) =>
  post(s, '/api/data/query', { database, schemaId, query });
const explain = (s: Session, query: unknown, database = 'crm', schemaId = SCHEMA) =>
  post(s, '/api/data/explain', { database, schemaId, query });
const exportRows = (s: Session, body: Json = {}) =>
  post(s, '/api/data/export', { database: 'crm', schemaId: SCHEMA, table: CUST, ...body });
const importRows = (s: Session, mode: 'validate' | 'commit', rows: Json[], extra: Json = {}) =>
  post(s, '/api/data/import', {
    database: 'crm',
    schemaId: SCHEMA,
    table: CUST,
    mode,
    rows,
    ...extra,
  });
const grant = (body: Json) => admin('POST', '/_admin/grants', body);
const countRows = async (s: Session): Promise<number> =>
  (await run(s, q.count(CUST))).body.data.result.count as number;

const customer = (id: string, extra: Json = {}): Json => ({
  [C_ID]: id,
  [C_NAME]: `Name ${id}`,
  [C_OWNER]: 'someone',
  [C_STATUS]: 'new',
  ...extra,
});

async function seed(s: Session, n: number): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    const r = await run(
      s,
      q.create(CUST, {
        [C_ID]: lit.text(`c${i}`),
        [C_NAME]: lit.text(`Name ${i}`),
        [C_OWNER]: lit.text(i % 2 === 0 ? s.userId : 'other'),
        [C_SSN]: lit.text(`SECRET-${i}`),
        [C_STATUS]: lit.text('new'),
      }),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
}

describe('query diagnostics (explain)', () => {
  it('reports tables, fields, adapter and access without executing or leaking SQL', async () => {
    const owner = await sessionFor();
    const res = await explain(
      owner,
      q.findMany(CUST, {
        filter: f.eq(C_NAME, lit.text('Ada')),
        orderBy: [{ field: C_NAME, direction: 'asc' }],
        limit: 5,
      }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const d = res.body.data.diagnostics;
    expect(d).toMatchObject({
      operation: 'findMany',
      database: 'crm',
      schemaId: SCHEMA,
      schemaVersion: '1.0.0',
      tableId: CUST,
      adapter: { kind: 'sqlite', translated: false },
      access: { operations: ['read'], fieldRestricted: false, rowScoped: false },
      pagination: { limit: 5, cursor: false },
      includes: [],
    });
    expect(d.fields.referenced).toEqual([C_NAME]);
    expect(d.queryDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    // No SQL, no values, no physical identifiers.
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/\bselect\b|\bfrom\b|\bwhere\b|"sql"|\bAda\b/i);

    // Writes are explained, never executed.
    const w = await explain(owner, customerCreate('x1'));
    expect(w.status, JSON.stringify(w.body)).toBe(200);
    expect(w.body.data.diagnostics.access.operations).toEqual(['create']);
    expect(await countRows(owner)).toBe(0);
  });

  it('refuses exactly what the gateway refuses — identical error for denied, ghost db and ghost schema', async () => {
    const owner = await sessionFor();
    await run(owner, customerCreate('c1'));
    const dee = await persona('member');
    const real = await explain(dee, q.findMany(CUST));
    const ghostDb = await explain(dee, q.findMany(CUST), 'ghost');
    const ghostSchema = await explain(dee, q.findMany(CUST), 'crm', 'no.such.schema');
    for (const r of [real, ghostDb, ghostSchema]) {
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('PERMISSION_DENIED');
    }
    expect(JSON.stringify(real.body)).toBe(JSON.stringify(ghostDb.body));
    expect(JSON.stringify(real.body)).toBe(JSON.stringify(ghostSchema.body));

    // Parity with execute over a battery of requests (owner and restricted member).
    await grant({
      subjectKind: 'user',
      subjectId: dee.userId,
      resource: `db/crm/table/${CUST}`,
      operations: ['read'],
      fields: [C_ID, C_NAME],
    });
    const battery: unknown[] = [
      q.findMany(CUST),
      q.findMany(CUST, { select: [C_SSN] }),
      q.findMany(CUST, { filter: f.eq(C_SSN, lit.text('SECRET')) }),
      q.findMany(CUST, { orderBy: [{ field: C_SSN, direction: 'asc' }] }),
      q.count(CUST, { filter: f.eq(C_SSN, lit.text('x')) }),
      q.update(CUST, lit.text('c1'), { [C_NAME]: lit.text('n') }),
      { op: 'findMany', table: "tbl_cust'; DROP TABLE x;--" },
      { op: 'findMany', table: 'tbl_nope' },
      q.findMany(CUST, { select: ['fld_nope'] }),
      { op: 'raw', sql: 'select 1' },
      { ...q.findMany(CUST), extra: true },
      q.findMany(CUST, { filter: f.eq(C_NAME, lit.integer(1)) }),
    ];
    for (const s of [owner, dee]) {
      for (const query of battery) {
        const viaRun = await run(s, query);
        const viaExplain = await explain(s, query);
        // A successful execute may be a successful explain; any refusal must be the same refusal.
        if (viaRun.status === 200) expect(viaExplain.status, JSON.stringify(query)).toBe(200);
        else {
          expect(viaExplain.status, JSON.stringify(query)).toBe(viaRun.status);
          expect(viaExplain.body.error.code).toBe(viaRun.body.error.code);
        }
      }
    }
  });

  it('is field-restricted for limited callers and never names a denied field', async () => {
    const owner = await sessionFor();
    await run(owner, customerCreate('c1'));
    const dee = await persona('member');
    await grant({
      subjectKind: 'user',
      subjectId: dee.userId,
      resource: `db/crm/table/${CUST}`,
      operations: ['read'],
      fields: [C_ID, C_NAME],
    });
    const ok = await explain(dee, q.findMany(CUST, { select: [C_NAME] }));
    expect(ok.status).toBe(200);
    expect(ok.body.data.diagnostics.access.fieldRestricted).toBe(true);
    expect(JSON.stringify(ok.body)).not.toContain(C_SSN);
    const no = await explain(dee, q.findMany(CUST, { select: [C_SSN] }));
    expect(no.status).toBe(403);
    expect(JSON.stringify(no.body)).not.toContain(C_SSN);
    // An unknown field and a denied field are indistinguishable to a restricted caller.
    const ghost = await explain(dee, q.findMany(CUST, { select: ['fld_ghost'] }));
    expect(JSON.stringify(ghost.body)).toBe(JSON.stringify(no.body));
  });

  it('flags row scoping and authorizes every include hop', async () => {
    const owner = await sessionFor();
    const vee = await persona('viewer');
    await grant({
      subjectKind: 'user',
      subjectId: vee.userId,
      resource: `db/crm/table/${CUST}`,
      operations: ['read'],
      rowPredicate: { op: 'eq', field: C_OWNER, value: { ref: 'actor.userId' } },
    });
    const include = [{ reference: referenceIdSchema.parse(C_ORG) }];
    const scoped = await explain(vee, q.findMany(CUST));
    expect(scoped.body.data.diagnostics.access.rowScoped).toBe(true);

    // Customers readable, orgs not: the hop is refused (and so is the real query).
    const hopDenied = await explain(vee, q.findMany(CUST, { include }));
    expect(hopDenied.status).toBe(403);
    expect((await run(vee, q.findMany(CUST, { include }))).status).toBe(403);

    await grant({
      subjectKind: 'user',
      subjectId: vee.userId,
      resource: `db/crm/table/${ORG}`,
      operations: ['read'],
    });
    const hop = await explain(vee, q.findMany(CUST, { include }));
    expect(hop.status, JSON.stringify(hop.body)).toBe(200);
    expect(hop.body.data.diagnostics.includes).toEqual([
      { reference: C_ORG, direction: 'belongs-to', kind: 'same-db', targetTable: ORG, depth: 1 },
    ]);
    // The owner can see the same plan.
    expect((await explain(owner, q.findMany(CUST, { include }))).status).toBe(200);
  });

  it('is transport-hardened and declines translated diagnostics instead of guessing', async () => {
    const owner = await sessionFor();
    const body = { database: 'crm', schemaId: SCHEMA, query: q.findMany(CUST) };
    const raw = (headers: Record<string, string>) =>
      httpCall(runner.port, 'POST', '/api/data/explain', { headers, body });
    expect((await raw({})).status).toBe(401);
    expect((await raw({ cookie: owner.cookie, origin: runner.url })).status).toBe(403);
    expect(
      (
        await raw({
          cookie: owner.cookie,
          origin: 'http://evil.example',
          'x-csrf-token': owner.csrf,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await httpCall(runner.port, 'GET', '/api/data/explain', {
          headers: { cookie: owner.cookie },
        })
      ).status,
    ).toBe(400);
    const same = await post(owner, '/api/data/explain', { ...body, consumerVersion: '1.0.0' });
    expect(same.status).toBe(200); // equal to the deployed version: not translated
    const other = await post(owner, '/api/data/explain', { ...body, consumerVersion: '0.9.0' });
    expect(other.status).toBe(501);
    expect(other.body.error.code).toBe('CAPABILITY_UNAVAILABLE');
    // Identity is never read from the body.
    const forged = await post(owner, '/api/data/explain', { ...body, userId: 'usr_x' });
    expect(forged.status).toBe(422);
  });
});

function customerCreate(id: string) {
  return q.create(CUST, {
    [C_ID]: lit.text(id),
    [C_NAME]: lit.text(`Name ${id}`),
    [C_OWNER]: lit.text('o'),
    [C_STATUS]: lit.text('new'),
  });
}

describe('export', () => {
  it('pages through the gateway with cursors and returns plain values only', async () => {
    const owner = await sessionFor();
    await seed(owner, 5);
    const first = await exportRows(owner, {
      limit: 2,
      orderBy: [{ field: C_ID, direction: 'asc' }],
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const page1 = first.body.data.export;
    expect(page1).toMatchObject({
      format: 'platform.data-export/v1',
      table: CUST,
      rowCount: 2,
      complete: false,
    });
    expect(page1.rows[0]).not.toHaveProperty('_platform_rev');
    const ids: string[] = page1.rows.map((r: Json) => r[C_ID]);
    let cursor = page1.nextCursor as string | undefined;
    while (cursor) {
      const next = await exportRows(owner, {
        limit: 2,
        orderBy: [{ field: C_ID, direction: 'asc' }],
        cursor,
      });
      expect(next.status, JSON.stringify(next.body)).toBe(200);
      ids.push(...next.body.data.export.rows.map((r: Json) => r[C_ID]));
      cursor = next.body.data.export.nextCursor;
    }
    expect(ids).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
  });

  it('applies field and row policy exactly like the gateway', async () => {
    const owner = await sessionFor();
    await seed(owner, 4);
    const dee = await persona('member');
    expect((await exportRows(dee)).status).toBe(403); // default deny
    await grant({
      subjectKind: 'user',
      subjectId: dee.userId,
      resource: `db/crm/table/${CUST}`,
      operations: ['read'],
      fields: [C_ID, C_NAME, C_OWNER], // a row predicate may only reference readable fields
      rowPredicate: { op: 'eq', field: C_OWNER, value: { ref: 'actor.userId' } },
    });
    const own = await run(
      owner,
      q.update(CUST, lit.text('c1'), { [C_OWNER]: lit.text(dee.userId) }),
    );
    expect(own.status).toBe(200);
    const ok = await exportRows(dee);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.export.rows.map((r: Json) => r[C_ID])).toEqual(['c1']);
    expect(Object.keys(ok.body.data.export.rows[0]).sort()).toEqual([C_ID, C_NAME, C_OWNER].sort());
    expect(JSON.stringify(ok.body)).not.toContain('SECRET');
    expect((await exportRows(dee, { select: [C_SSN] })).status).toBe(403);
    expect((await exportRows(dee, { filter: f.eq(C_SSN, lit.text('SECRET-1')) })).status).toBe(403);
  });

  it('bounds the page size and rejects unknown keys', async () => {
    const owner = await sessionFor();
    expect((await exportRows(owner, { limit: 501 })).status).toBe(422);
    expect((await exportRows(owner, { userId: 'usr_x' })).status).toBe(422);
    expect((await exportRows(owner, { table: 'tbl_nope' })).status).toBe(422);
  });
});

describe('import validation', () => {
  it('reports every problem per row and writes nothing', async () => {
    const owner = await sessionFor();
    const res = await importRows(owner, 'validate', [
      customer('ok1', { [C_AGE]: 41, [C_BAL]: '12.5' }),
      { ...customer('bad1'), fld_nope: 1 }, // unknown field
      customer('bad2', { [C_STATUS]: 'gold' }), // enum
      customer('bad3', { [C_AGE]: 'forty' }), // wrong type
      customer('bad4', { [C_BAL]: 12.5 }), // float for decimal
      { [C_ID]: 'bad5', [C_OWNER]: 'x' }, // missing name + status
      customer('bad6', { [C_NAME]: null }), // null in non-nullable
      {}, // empty
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const report = res.body.data.import;
    expect(report.mode).toBe('validate');
    expect(report.valid).toBe(false);
    const byRow = (n: number) =>
      (report.issues as Json[]).filter((i) => i.row === n).map((i) => i.code);
    expect(byRow(0)).toEqual([]);
    expect(byRow(1)).toContain('UNKNOWN_FIELD');
    expect(byRow(2)).toContain('INVALID_VALUE');
    expect(byRow(3)).toContain('INVALID_VALUE');
    expect(byRow(4)).toContain('INVALID_VALUE');
    expect(byRow(5)).toEqual(['MISSING_REQUIRED', 'MISSING_REQUIRED']);
    expect(byRow(6)).toContain('INVALID_VALUE');
    expect(byRow(7).length).toBeGreaterThan(0);
    // No echoed values.
    expect(JSON.stringify(report)).not.toMatch(/gold|forty/);
    expect(await countRows(owner)).toBe(0);
  });

  it('accepts a clean batch, still writes nothing, and bounds the report', async () => {
    const owner = await sessionFor();
    const ok = await importRows(owner, 'validate', [
      customer('a', { [C_AGE]: 1 }),
      customer('b', { [C_BAL]: '0.1', [C_SSN]: null }),
    ]);
    expect(ok.body.data.import, JSON.stringify(ok.body.data.import)).toMatchObject({
      valid: true,
      issueCount: 0,
      rowCount: 2,
    });
    expect(await countRows(owner)).toBe(0);

    const many = await importRows(
      owner,
      'validate',
      Array.from({ length: 200 }, (_, i) => ({ [C_ID]: `r${i}` })),
    );
    expect(many.body.data.import.issueCount).toBeGreaterThan(50);
    expect(many.body.data.import.issues).toHaveLength(50);
    expect((await importRows(owner, 'validate', [])).status).toBe(422);
    expect(
      (
        await importRows(
          owner,
          'validate',
          Array.from({ length: 501 }, () => ({})),
        )
      ).status,
    ).toBe(422);
  });

  it('is authorized as `create` on the table, field by field, before anything is looked up', async () => {
    const owner = await sessionFor();
    const dee = await persona('member');
    const rows = [customer('d1')];
    // No grant: identical refusal for a real table, a ghost table and a ghost database.
    const real = await importRows(dee, 'validate', rows);
    const ghostTable = await post(dee, '/api/data/import', {
      database: 'crm',
      schemaId: SCHEMA,
      table: 'tbl_ghost',
      mode: 'validate',
      rows,
    });
    const ghostDb = await post(dee, '/api/data/import', {
      database: 'ghost',
      schemaId: SCHEMA,
      table: CUST,
      mode: 'validate',
      rows,
    });
    for (const r of [real, ghostTable, ghostDb]) expect(r.status).toBe(403);
    expect(JSON.stringify(real.body)).toBe(JSON.stringify(ghostDb.body));
    expect(JSON.stringify(real.body)).toBe(JSON.stringify(ghostTable.body));

    // Read grant is not create.
    await grant({
      subjectKind: 'user',
      subjectId: dee.userId,
      resource: `db/crm/table/${CUST}`,
      operations: ['read'],
    });
    expect((await importRows(dee, 'commit', rows)).status).toBe(403);

    // Create limited to some fields: denied and unknown fields are indistinguishable. (Grants held by
    // one user combine into a single permission set, so use a fresh user with only this grant.)
    const erin = await persona('member');
    await grant({
      subjectKind: 'user',
      subjectId: erin.userId,
      resource: `db/crm/table/${CUST}`,
      operations: ['create'],
      fields: [C_ID, C_NAME, C_OWNER, C_STATUS],
    });
    const denied = await importRows(erin, 'validate', [customer('d2', { [C_SSN]: 'x' })]);
    const unknown = await importRows(erin, 'validate', [{ ...customer('d3'), fld_ghost: 'x' }]);
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).toBe(JSON.stringify(unknown.body));
    expect((await importRows(erin, 'validate', [customer('d4')])).body.data.import.valid).toBe(
      true,
    );
    expect(await countRows(owner)).toBe(0);
  });
});

describe('import commit', () => {
  it('commits in bounded atomic batches through the gateway and round-trips with export', async () => {
    const owner = await sessionFor();
    const rows = Array.from({ length: 120 }, (_, i) =>
      customer(`r${String(i).padStart(3, '0')}`, { [C_AGE]: i, [C_BAL]: `${i}.25` }),
    );
    const res = await importRows(owner, 'commit', rows);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.import).toMatchObject({
      mode: 'commit',
      rowCount: 120,
      committedRows: 120,
      committedBatches: 3,
    });
    expect(await countRows(owner)).toBe(120);

    // Exact decimals and integers survive.
    const one = await run(owner, q.findById(CUST, lit.text('r007')));
    expect(one.body.data.result.row[C_BAL]).toBe('7.25');
    expect(one.body.data.result.row[C_AGE]).toBe(7);

    const exported = await exportRows(owner, {
      limit: 500,
      orderBy: [{ field: C_ID, direction: 'asc' }],
    });
    expect(exported.body.data.export.rowCount).toBe(120);
    expect(exported.body.data.export.rows[7]).toMatchObject({ [C_ID]: 'r007', [C_BAL]: '7.25' });
  });

  it('refuses invalid rows (422) without writing a single row', async () => {
    const owner = await sessionFor();
    const res = await importRows(owner, 'commit', [
      customer('ok'),
      customer('bad', { [C_AGE]: 'x' }),
    ]);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.details.issues[0]).toMatchObject({ row: 1, code: 'INVALID_VALUE' });
    expect(await countRows(owner)).toBe(0);
  });

  it('reports a conflicting batch honestly: earlier batches stay, the failing batch rolls back', async () => {
    const owner = await sessionFor();
    expect((await importRows(owner, 'commit', [customer('r075')])).status).toBe(200);
    const rows = Array.from({ length: 100 }, (_, i) => customer(`r${String(i).padStart(3, '0')}`));
    const res = await importRows(owner, 'commit', rows);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    expect(res.body.error.details).toMatchObject({
      committedBatches: 1,
      committedRows: 50,
      failedBatch: 1,
      failedRowRange: [50, 99],
    });
    // 1 pre-existing + first batch (50) committed; the failing batch (50..99) wrote nothing.
    expect(await countRows(owner)).toBe(51);
    expect((await run(owner, q.findById(CUST, lit.text('r099')))).body.data.result.row).toBeNull();
  });

  it('is retry-safe with an importKey and refuses a body that tries to choose identity', async () => {
    const owner = await sessionFor();
    const rows = [customer('k1'), customer('k2'), customer('k3')];
    const first = await importRows(owner, 'commit', rows, { importKey: 'job-1' });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const again = await importRows(owner, 'commit', rows, { importKey: 'job-1' });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(await countRows(owner)).toBe(3);
    // Without a key a retry is a plain conflict (nothing is silently duplicated or overwritten).
    expect((await importRows(owner, 'commit', rows)).status).toBe(409);

    const forged = await importRows(owner, 'commit', [customer('z')], { userId: 'usr_x' });
    expect(forged.status).toBe(422);
    expect(await countRows(owner)).toBe(3);
  });

  it('enforces row-predicate create checks through the gateway on commit', async () => {
    const owner = await sessionFor();
    const vee = await persona('viewer');
    await grant({
      subjectKind: 'user',
      subjectId: vee.userId,
      resource: `db/crm/table/${CUST}`,
      operations: ['create', 'read'],
      rowPredicate: { op: 'eq', field: C_OWNER, value: { ref: 'actor.userId' } },
    });
    const bad = await importRows(vee, 'commit', [
      customer('v1', { [C_OWNER]: vee.userId }),
      customer('v2', { [C_OWNER]: 'someone-else' }),
    ]);
    expect(bad.status).toBe(403); // the whole batch fails; nothing is written
    expect(await countRows(owner)).toBe(0);
    const ok = await importRows(vee, 'commit', [customer('v3', { [C_OWNER]: vee.userId })]);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await countRows(owner)).toBe(1);
  });

  it('writes audit rows with the operation and outcome, never row values', async () => {
    const owner = await sessionFor();
    await importRows(owner, 'commit', [customer('aud1', { [C_SSN]: 'VERY-SECRET-IMPORT-VALUE' })]);
    await explain(owner, q.findMany(CUST, { filter: f.eq(C_NAME, lit.text('VERY-SECRET-NAME')) }));
    const log = readFileSync(join(root, '.platform', 'logs', 'runner.log'), 'utf8');
    expect(log).not.toContain('VERY-SECRET-IMPORT-VALUE');
    expect(log).not.toContain('VERY-SECRET-NAME');
  });
});
