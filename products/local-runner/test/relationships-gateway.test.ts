import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lit, q } from '@meitheal/query';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';
import { httpCall } from './http-helpers.js';

const SCHEMA = 'crm.rel2';
const ORG = 'tbl_org';
const CUST = 'tbl_cust';
const NOTE = 'tbl_note';
const F_OID = 'fld_oid';
const F_ONAME = 'fld_oname';
const F_CID = 'fld_cid';
const F_CNAME = 'fld_cname';
const F_CORG = 'fld_corg';
const F_NID = 'fld_nid';
const F_NBODY = 'fld_nbody';
const F_NCUST = 'fld_ncust';

const EXT_SCHEMA = 'ext.items';
const EXT = 'tbl_ext';
const F_EID = 'fld_eid';
const F_ELABEL = 'fld_elabel';
const F_CEXT = 'fld_cext';

const primaryIr = canonicalizeSchema(
  defineSchema({
    id: SCHEMA,
    version: '1.0.0',
    tables: {
      orgs: table('orgs', {
        id: ORG,
        primaryKey: [F_OID],
        fields: { id: t.text({ id: F_OID }), name: t.text({ id: F_ONAME }) },
      }),
      customers: table('customers', {
        id: CUST,
        primaryKey: [F_CID],
        fields: {
          id: t.text({ id: F_CID }),
          name: t.text({ id: F_CNAME }),
          orgId: t
            .text({ id: F_CORG })
            .nullable()
            .references({ kind: 'same-db', tableId: ORG, onDelete: 'restrict' }),
          extId: t.text({ id: F_CEXT }).nullable().references({
            kind: 'cross-db',
            schemaId: EXT_SCHEMA,
            tableId: EXT,
            onDelete: 'restrict',
          }),
        },
      }),
      notes: table('notes', {
        id: NOTE,
        primaryKey: [F_NID],
        fields: {
          id: t.text({ id: F_NID }),
          body: t.text({ id: F_NBODY }),
          customerId: t
            .text({ id: F_NCUST })
            .references({ kind: 'same-db', tableId: CUST, onDelete: 'restrict' }),
        },
      }),
    },
  }),
);

const extIr = canonicalizeSchema(
  defineSchema({
    id: EXT_SCHEMA,
    version: '1.0.0',
    tables: {
      items: table('items', {
        id: EXT,
        primaryKey: [F_EID],
        fields: {
          id: t.text({ id: F_EID }),
          label: t.text({ id: F_ELABEL }),
        },
      }),
    },
  }),
);

let dir: string;
let runner: RunningRunner;
let key: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'rel-gw-'));
  const root = join(dir, 'ws');
  initWorkspace(root);
  const shell = join(dir, 'shell');
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<title>s</title>');
  runner = await startRunner({ root, shutdownGraceMs: 300, testMode: true, shellDir: shell });
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  await admin('POST', '/_admin/databases', { alias: 'crm' });
  await admin('POST', '/_admin/databases', { alias: 'ext' });
  await admin('POST', '/_admin/schemas/publish', { definition: primaryIr });
  await admin('POST', '/_admin/schemas/publish', { definition: extIr });
  await admin('POST', '/_admin/schemas/deploy', {
    database: 'crm',
    schemaId: SCHEMA,
    version: '1.0.0',
  });
  await admin('POST', '/_admin/schemas/deploy', {
    database: 'ext',
    schemaId: EXT_SCHEMA,
    version: '1.0.0',
  });
});

afterEach(async () => {
  await runner.stop('test-cleanup');
  rmSync(dir, { recursive: true, force: true });
});

const admin = (method: string, path: string, body?: unknown) =>
  httpCall(runner.port, method, path, { body, headers: { authorization: `Bearer ${key}` } });

async function owner() {
  const ex = await admin('POST', '/_admin/exchange', {});
  const login = await httpCall(runner.port, 'POST', '/auth/exchange', {
    headers: { origin: runner.url },
    body: { code: ex.body.data.code },
  });
  return {
    cookie: (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!,
    csrf: login.body.data.csrfToken as string,
  };
}

const run = (
  s: { cookie: string; csrf: string },
  query: unknown,
  database = 'crm',
  schemaId = SCHEMA,
) =>
  httpCall(runner.port, 'POST', '/api/data/query', {
    headers: { cookie: s.cookie, origin: runner.url, 'x-csrf-token': s.csrf },
    body: { database, schemaId, query },
  });

describe('06.05 relationships via data gateway', () => {
  it('same-db belongs-to + has-many includes', async () => {
    const s = await owner();
    expect(
      (await run(s, q.create(ORG, { [F_OID]: lit.text('o1'), [F_ONAME]: lit.text('Acme') })))
        .status,
    ).toBe(200);
    expect(
      (
        await run(
          s,
          q.create(CUST, {
            [F_CID]: lit.text('c1'),
            [F_CNAME]: lit.text('Ada'),
            [F_CORG]: lit.text('o1'),
            [F_CEXT]: lit.null(),
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await run(
          s,
          q.create(NOTE, {
            [F_NID]: lit.text('n1'),
            [F_NBODY]: lit.text('hi'),
            [F_NCUST]: lit.text('c1'),
          }),
        )
      ).status,
    ).toBe(200);

    const found = await run(
      s,
      q.findById(CUST, lit.text('c1'), {
        include: [
          { reference: F_CORG as never, select: [F_ONAME as never] },
          { reference: F_NCUST as never, orderBy: [{ field: F_NID as never, direction: 'asc' }] },
        ],
      }),
    );
    expect(found.status, JSON.stringify(found.body)).toBe(200);
    const inc = found.body.data.result.row._include;
    expect(inc[F_CORG].row[F_ONAME]).toBe('Acme');
    expect(inc[F_NCUST].rows).toHaveLength(1);
  });

  it('cross-db include resolves with missing:true for dangling keys', async () => {
    const s = await owner();
    expect(
      (
        await run(
          s,
          q.create(EXT, { [F_EID]: lit.text('e1'), [F_ELABEL]: lit.text('Ext') }),
          'ext',
          EXT_SCHEMA,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await run(
          s,
          q.create(CUST, {
            [F_CID]: lit.text('c1'),
            [F_CNAME]: lit.text('Ada'),
            [F_CORG]: lit.null(),
            [F_CEXT]: lit.text('e1'),
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await run(
          s,
          q.create(CUST, {
            [F_CID]: lit.text('c2'),
            [F_CNAME]: lit.text('Bob'),
            [F_CORG]: lit.null(),
            [F_CEXT]: lit.text('missing'),
          }),
        )
      ).status,
    ).toBe(200);

    const ok = await run(
      s,
      q.findById(CUST, lit.text('c1'), {
        include: [{ reference: F_CEXT as never, select: [F_ELABEL as never] }],
      }),
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.result.row._include[F_CEXT].row[F_ELABEL]).toBe('Ext');

    const dang = await run(
      s,
      q.findById(CUST, lit.text('c2'), {
        include: [{ reference: F_CEXT as never }],
      }),
    );
    expect(dang.status).toBe(200);
    expect(dang.body.data.result.row._include[F_CEXT].row).toBeNull();
    expect(dang.body.data.result.row._include[F_CEXT].missing).toBe(true);
  });

  it('denied hop on include target is PERMISSION_DENIED (not silent)', async () => {
    const s = await owner();
    await run(s, q.create(ORG, { [F_OID]: lit.text('o1'), [F_ONAME]: lit.text('Acme') }));
    await run(
      s,
      q.create(CUST, {
        [F_CID]: lit.text('c1'),
        [F_CNAME]: lit.text('Ada'),
        [F_CORG]: lit.text('o1'),
        [F_CEXT]: lit.null(),
      }),
    );
    const member = (await admin('POST', '/_admin/users', { displayName: 'M', role: 'member' })).body
      .data.user;
    await admin('POST', '/_admin/grants', {
      subjectKind: 'user',
      subjectId: member.id,
      resource: `db/crm/table/${CUST}`,
      operations: ['read'],
    });
    // deliberately no grant on ORG
    const ex = await admin('POST', '/_admin/exchange', { as: member.id });
    const login = await httpCall(runner.port, 'POST', '/auth/exchange', {
      headers: { origin: runner.url },
      body: { code: ex.body.data.code },
    });
    const ms = {
      cookie: (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!,
      csrf: login.body.data.csrfToken as string,
    };
    const denied = await run(
      ms,
      q.findById(CUST, lit.text('c1'), { include: [{ reference: F_CORG as never }] }),
    );
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('PERMISSION_DENIED');
  });

  it('same-db FK restrict blocks deleting referenced org', async () => {
    const s = await owner();
    await run(s, q.create(ORG, { [F_OID]: lit.text('o1'), [F_ONAME]: lit.text('Acme') }));
    await run(
      s,
      q.create(CUST, {
        [F_CID]: lit.text('c1'),
        [F_CNAME]: lit.text('Ada'),
        [F_CORG]: lit.text('o1'),
        [F_CEXT]: lit.null(),
      }),
    );
    const del = await run(s, q.delete(ORG, lit.text('o1')));
    expect(del.status).toBe(422);
    expect(del.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('resolveRefs batches keys and reports missing', async () => {
    const s = await owner();
    await run(s, q.create(ORG, { [F_OID]: lit.text('o1'), [F_ONAME]: lit.text('Acme') }));
    const res = await run(s, q.resolveRefs(CUST, F_CORG, [lit.text('o1'), lit.text('nope')]));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.result.kind).toBe('refs');
    expect(res.body.data.result.refs[0].missing).toBe(false);
    expect(res.body.data.result.refs[1].missing).toBe(true);
  });

  it('adapted consumerVersion still rejects include rewrite', async () => {
    const s = await owner();
    const res = await httpCall(runner.port, 'POST', '/api/data/query', {
      headers: { cookie: s.cookie, origin: runner.url, 'x-csrf-token': s.csrf },
      body: {
        database: 'crm',
        schemaId: SCHEMA,
        consumerVersion: '9.9.9',
        query: q.findById(CUST, lit.text('c1'), {
          include: [{ reference: F_CORG as never }],
        }),
      },
    });
    // unknown consumer version or include rewrite — must not silently succeed
    expect([404, 501, 422]).toContain(res.status);
  });
});
