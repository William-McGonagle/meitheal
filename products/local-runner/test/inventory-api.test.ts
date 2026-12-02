import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';
import { httpCall } from './http-helpers.js';

const ir = (version: string, extra = false) =>
  canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version,
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.text({ id: 'fld_id' }),
            ...(extra ? { note: t.text({ id: 'fld_note' }).nullable() } : {}),
          },
        }),
      },
    }),
  );

let dir: string;
let runner: RunningRunner;
let key: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'inv-'));
  const root = join(dir, 'ws');
  initWorkspace(root);
  const shell = join(dir, 'shell');
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<title>s</title>');
  runner = await startRunner({ root, shutdownGraceMs: 300, testMode: true, shellDir: shell });
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  await admin('POST', '/_admin/databases', { alias: 'crm' });
  await admin('POST', '/_admin/schemas/publish', { definition: ir('1.0.0') });
  await admin('POST', '/_admin/schemas/publish', { definition: ir('1.1.0', true) });
  await admin('POST', '/_admin/schemas/deploy', {
    database: 'crm',
    schemaId: 'crm.customers',
    version: '1.0.0',
  });
});
afterEach(async () => {
  await runner.stop('test-cleanup');
  rmSync(dir, { recursive: true, force: true });
});
const admin = (method: string, path: string, body?: unknown) =>
  httpCall(runner.port, method, path, { body, headers: { authorization: `Bearer ${key}` } });
async function cookieFor(role?: string) {
  let as: string | undefined;
  if (role) {
    as = (await admin('POST', '/_admin/users', { displayName: `P ${role}`, role })).body.data.user
      .id;
  }
  const ex = await admin('POST', '/_admin/exchange', as ? { as } : {});
  const login = await httpCall(runner.port, 'POST', '/auth/exchange', {
    headers: { origin: runner.url },
    body: { code: ex.body.data.code },
  });
  return (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!;
}
const api = (path: string, cookie: string) =>
  httpCall(runner.port, 'GET', path, { headers: { cookie } });

describe('database and schema inventory APIs', () => {
  it('shows metadata to the owner and developer, never file names, and denies members and viewers', async () => {
    for (const role of [undefined, 'developer'] as const) {
      const cookie = await cookieFor(role);
      const dbs = await api('/api/databases', cookie);
      expect(dbs.status, String(role)).toBe(200);
      expect(dbs.body.data.databases[0]).toMatchObject({
        alias: 'crm',
        status: 'active',
        deployments: [{ schemaId: 'crm.customers', version: '1.0.0', generation: 1 }],
      });
      expect(JSON.stringify(dbs.body)).not.toContain('.sqlite');

      const list = await api('/api/schemas', cookie);
      expect(list.body.data.schemas[0].versions.map((v: { version: string }) => v.version)).toEqual(
        ['1.0.0', '1.1.0'],
      );
      const version = await api(
        '/api/schemas/version?schemaId=crm.customers&version=1.1.0',
        cookie,
      );
      expect(version.body.data.schema.definition.tables[0].fields).toHaveLength(2);
      const diff = await api(
        '/api/schemas/diff?schemaId=crm.customers&from=1.0.0&to=1.1.0',
        cookie,
      );
      expect(diff.body.data.diff.suggestedBump).toBe('minor');
    }
    for (const role of ['member', 'viewer']) {
      const cookie = await cookieFor(role);
      for (const path of [
        '/api/databases',
        '/api/schemas',
        '/api/schemas/version?schemaId=a&version=1.0.0',
      ]) {
        expect((await api(path, cookie)).status, `${role} ${path}`).toBe(403);
      }
    }
  });

  it('validates parameters, requires a session, and reports capabilities honestly', async () => {
    const cookie = await cookieFor();
    expect((await api('/api/schemas/version', cookie)).status).toBe(422);
    expect((await api('/api/schemas/version?schemaId=x&version=9.9.9', cookie)).status).toBe(404);
    expect((await api('/api/schemas/diff?schemaId=crm.customers&from=1.0.0', cookie)).status).toBe(
      422,
    );
    expect((await httpCall(runner.port, 'GET', '/api/databases')).status).toBe(401);

    const caps = await httpCall(runner.port, 'POST', '/rpc/capabilities', { body: {} });
    const byId = Object.fromEntries(
      (caps.body.value.capabilities as Array<{ id: string; status: string }>).map((c) => [
        c.id,
        c.status,
      ]),
    );
    expect(byId).toMatchObject({
      databases: 'available',
      schemas: 'available',
      data: 'available',
    });
  });
});
