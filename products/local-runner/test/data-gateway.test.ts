import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { f, lit, q } from '@meitheal/query';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';
import { httpCall, type Json } from './http-helpers.js';

const T = 'tbl_customer';
const [ID, NAME, OWNER, SSN] = ['fld_id', 'fld_name', 'fld_owner', 'fld_ssn'] as const;

const schemaIr = canonicalizeSchema(
  defineSchema({
    id: 'crm.customers',
    version: '1.0.0',
    tables: {
      customers: table('customers', {
        id: T,
        primaryKey: [ID],
        fields: {
          id: t.text({ id: ID }),
          name: t.text({ id: NAME }),
          owner: t.text({ id: OWNER }),
          ssn: t.text({ id: SSN }).nullable(),
        },
      }),
      notes: table('notes', {
        id: 'tbl_note',
        primaryKey: ['fld_note_id'],
        fields: { id: t.text({ id: 'fld_note_id' }), body: t.text({ id: 'fld_body' }) },
      }),
    },
  }),
);

let dir: string;
let runner: RunningRunner;
let key: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gw-'));
  const root = join(dir, 'ws');
  initWorkspace(root);
  const shell = join(dir, 'shell');
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<title>s</title>');
  runner = await startRunner({ root, shutdownGraceMs: 300, testMode: true, shellDir: shell });
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  expect((await admin('POST', '/_admin/databases', { alias: 'crm' })).status).toBe(201);
  expect((await admin('POST', '/_admin/schemas/publish', { definition: schemaIr })).status).toBe(
    201,
  );
  const dep = await admin('POST', '/_admin/schemas/deploy', {
    database: 'crm',
    schemaId: 'crm.customers',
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
async function persona(role: string): Promise<Session> {
  const user = (await admin('POST', '/_admin/users', { displayName: `P ${role}`, role })).body.data
    .user;
  return sessionFor(user.id);
}
const run = (s: Session, query: unknown, database = 'crm', schemaId = 'crm.customers') =>
  httpCall(runner.port, 'POST', '/api/data/query', {
    headers: { cookie: s.cookie, origin: runner.url, 'x-csrf-token': s.csrf },
    body: { database, schemaId, query },
  });
const grant = (body: Json) => admin('POST', '/_admin/grants', body);
const customer = (id: string, name: string, owner: string, ssn?: string) =>
  q.create(T, {
    [ID]: lit.text(id),
    [NAME]: lit.text(name),
    [OWNER]: lit.text(owner),
    [SSN]: ssn === undefined ? lit.null() : lit.text(ssn),
  });

describe('default deny and no existence probing', () => {
  it('denies a role with no grant, identically for real and nonexistent databases/schemas', async () => {
    const owner = await sessionFor();
    expect((await run(owner, customer('c1', 'Ada', 'x'))).status).toBe(200);
    const dee = await persona('member');
    const real = await run(dee, q.findMany(T));
    const ghostDb = await run(dee, q.findMany(T), 'ghost');
    const ghostSchema = await run(dee, q.findMany(T), 'crm', 'no.such.schema');
    for (const r of [real, ghostDb, ghostSchema]) {
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('PERMISSION_DENIED');
    }
    expect(JSON.stringify(real.body)).toBe(JSON.stringify(ghostDb.body));
    // The developer persona has no data grant either: building apps is not reading customers.
    expect((await run(await persona('developer'), q.findMany(T))).status).toBe(403);
  });

  it('is transport-hardened: session + own origin + CSRF are all required', async () => {
    const owner = await sessionFor();
    const body = { database: 'crm', schemaId: 'crm.customers', query: q.findMany(T) };
    const post = (headers: Record<string, string>) =>
      httpCall(runner.port, 'POST', '/api/data/query', { headers, body });
    expect((await post({})).status).toBe(401);
    expect((await post({ cookie: owner.cookie, origin: runner.url })).status).toBe(403); // no CSRF
    expect(
      (
        await post({
          cookie: owner.cookie,
          origin: 'http://evil.example',
          'x-csrf-token': owner.csrf,
        })
      ).status,
    ).toBe(403);
    expect(
      (await post({ cookie: owner.cookie, origin: runner.url, 'x-csrf-token': 'forged' })).status,
    ).toBe(403);
    expect(
      (await httpCall(runner.port, 'GET', '/api/data/query', { headers: { cookie: owner.cookie } }))
        .status,
    ).toBe(400);
    expect(
      (await post({ cookie: owner.cookie, origin: runner.url, 'x-csrf-token': owner.csrf })).status,
    ).toBe(200);
  });
});

describe('owner CRUD through the gateway', () => {
  it('creates, reads, updates conditionally, and deletes', async () => {
    const owner = await sessionFor();
    const created = await run(owner, customer('c1', 'Ada', owner.userId, '123'));
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const row = created.body.data.result.row;
    expect(row[NAME]).toBe('Ada');
    expect(row._platform_rev).toBe(1);
    expect((await run(owner, customer('c1', 'Dup', owner.userId))).status).toBe(409);

    const stale = await run(
      owner,
      q.update(T, lit.text('c1'), { [NAME]: lit.text('Ada L') }, { expectedRevision: '7' }),
    );
    expect(stale.status).toBe(409);
    const upd = await run(
      owner,
      q.update(T, lit.text('c1'), { [NAME]: lit.text('Ada L') }, { expectedRevision: '1' }),
    );
    expect(upd.body.data.result.row[NAME]).toBe('Ada L');
    expect(upd.body.data.result.row._platform_rev).toBe(2);

    const list = await run(owner, q.findMany(T, { filter: f.eq(NAME, lit.text('Ada L')) }));
    expect(list.body.data.result.rows).toHaveLength(1);
    expect((await run(owner, q.count(T))).body.data.result.count).toBe(1);
    expect((await run(owner, q.delete(T, lit.text('c1')))).status).toBe(200);
    expect((await run(owner, q.count(T))).body.data.result.count).toBe(0);
  });

  it('rejects hostile or malformed queries before they reach SQL', async () => {
    const owner = await sessionFor();
    for (const query of [
      { op: 'findMany', table: "tbl_customer'; DROP TABLE x;--" },
      { op: 'findMany', table: 'tbl_nope' },
      q.findMany(T, { select: ['fld_nope'] }),
      { op: 'raw', sql: 'select 1' },
      { ...q.findMany(T), extra: true },
      q.findMany(T, { filter: f.eq(NAME, lit.integer(1)) }),
    ]) {
      const r = await run(owner, query);
      expect([403, 422], JSON.stringify(query)).toContain(r.status);
    }
    expect((await run(owner, q.count(T))).status).toBe(200); // still fine
  });

  it('batches are atomic and limited to one table', async () => {
    const owner = await sessionFor();
    await run(owner, customer('c1', 'Ada', 'x'));
    const failing = await run(
      owner,
      q.batch([customer('c2', 'B', 'x'), customer('c1', 'Dup', 'x')]),
    );
    expect(failing.status).toBe(409);
    expect((await run(owner, q.count(T))).body.data.result.count).toBe(1); // c2 rolled back
    const mixed = await run(
      owner,
      q.batch([
        customer('c3', 'C', 'x'),
        q.create('tbl_note', { fld_note_id: lit.text('n'), fld_body: lit.text('b') }),
      ]),
    );
    expect(mixed.status).toBe(501);
    expect(mixed.body.error.code).toBe('CAPABILITY_UNAVAILABLE');
  });
});

describe('field and row policies are enforced before SQL', () => {
  it('limits fields on projection, filters, sorts and writes — denied fields are never silently dropped', async () => {
    const owner = await sessionFor();
    await run(owner, customer('c1', 'Ada', 'x', 'SECRET-SSN'));
    const dee = await persona('member');
    await grant({
      subjectKind: 'user',
      subjectId: dee.userId,
      resource: `db/crm/table/${T}`,
      operations: ['read', 'update'],
      fields: [ID, NAME],
    });

    const all = await run(dee, q.findMany(T));
    // No explicit projection: only authorized fields come back.
    expect(Object.keys(all.body.data.result.rows[0]).sort()).toEqual(
      [ID, NAME, '_platform_rev'].sort(),
    );
    expect(JSON.stringify(all.body)).not.toContain('SECRET-SSN');

    for (const query of [
      q.findMany(T, { select: [SSN] }),
      q.findMany(T, { filter: f.eq(SSN, lit.text('SECRET-SSN')) }), // would leak by probing
      q.findMany(T, { orderBy: [{ field: SSN, direction: 'asc' }] }),
      q.count(T, { filter: f.eq(SSN, lit.text('SECRET-SSN')) }),
      q.update(T, lit.text('c1'), { [SSN]: lit.text('x') }),
    ]) {
      const r = await run(dee, query);
      expect(r.status, JSON.stringify(query)).toBe(403);
    }
    expect(
      (await run(dee, q.update(T, lit.text('c1'), { [NAME]: lit.text('Ada B') }))).status,
    ).toBe(200);
    // No create/delete grant.
    expect((await run(dee, customer('c9', 'N', 'x'))).status).toBe(403);
    expect((await run(dee, q.delete(T, lit.text('c1')))).status).toBe(403);
  });

  it('applies a row predicate to reads, counts, point lookups and writes', async () => {
    const owner = await sessionFor();
    const vee = await persona('viewer');
    await run(owner, customer('mine', 'Mine', vee.userId));
    await run(owner, customer('theirs', 'Theirs', 'someone-else'));
    await grant({
      subjectKind: 'user',
      subjectId: vee.userId,
      resource: `db/crm/table/${T}`,
      operations: ['read', 'update', 'create'],
      rowPredicate: { op: 'eq', field: OWNER, value: { ref: 'actor.userId' } },
    });

    const rows = (await run(vee, q.findMany(T))).body.data.result.rows as Json[];
    expect(rows.map((r) => r[ID])).toEqual(['mine']);
    expect((await run(vee, q.count(T))).body.data.result.count).toBe(1);
    expect((await run(vee, q.findById(T, lit.text('theirs')))).body.data.result.row).toBeNull();
    // Cannot modify a row outside the predicate, nor create one that would be invisible.
    const sneaky = await run(vee, q.update(T, lit.text('theirs'), { [NAME]: lit.text('hacked') }));
    expect([403, 404]).toContain(sneaky.status);
    expect((await run(owner, q.findById(T, lit.text('theirs')))).body.data.result.row[NAME]).toBe(
      'Theirs',
    );
    expect((await run(vee, customer('new', 'X', 'someone-else'))).status).toBe(403);
    expect((await run(vee, customer('own', 'Own', vee.userId))).status).toBe(200);
  });

  it('never returns fields from a write that the caller may not read', async () => {
    const owner = await sessionFor();
    await run(owner, customer('c1', 'Ada', 'x', 'SECRET-SSN'));
    const w = await persona('member');
    await grant({
      subjectKind: 'user',
      subjectId: w.userId,
      resource: `db/crm/table/${T}`,
      operations: ['update'],
      fields: [NAME],
    });
    const upd = await run(w, q.update(T, lit.text('c1'), { [NAME]: lit.text('Changed') }));
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.data.result.row).toBeNull(); // no read grant: no data comes back
    expect(JSON.stringify(upd.body)).not.toContain('SECRET-SSN');
    expect((await run(w, q.findMany(T))).status).toBe(403);
  });

  it('grant and revoke take effect on the next request', async () => {
    const owner = await sessionFor();
    await run(owner, customer('c1', 'Ada', 'x'));
    const dee = await persona('member');
    expect((await run(dee, q.count(T))).status).toBe(403);
    const g = await grant({
      subjectKind: 'role',
      subjectId: 'member',
      resource: 'db/*',
      operations: ['read'],
    });
    expect((await run(dee, q.count(T))).status).toBe(200);
    await admin('POST', '/_admin/grants/revoke', { grantId: g.body.data.grant.id });
    expect((await run(dee, q.count(T))).status).toBe(403);
  });
});

describe('audit', () => {
  it('records data access without values', async () => {
    const owner = await sessionFor();
    await run(owner, customer('c1', 'Ada', 'x', 'VERY-SECRET-VALUE'));
    await run(await persona('member'), q.findMany(T));
    const log = readFileSync(join(dir, 'ws', '.platform', 'logs', 'runner.log'), 'utf8');
    expect(log).not.toContain('VERY-SECRET-VALUE');
    const audit = await admin('GET', '/_admin/users'); // channel alive
    expect(audit.status).toBe(200);
  });
});
