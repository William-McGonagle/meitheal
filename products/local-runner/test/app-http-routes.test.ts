/**
 * ADR-0013 runner wiring: control-plane API keys, `/api/apps/<appId>/…` dispatch, and `authMode`
 * enforcement on `POST /api/functions/invoke`. Real runner + real child process + real compiler artifact.
 * No secrets are committed: every key is minted at runtime into a temp workspace.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiKey, createAppRegistry, openControlDb } from '@meitheal/adapter-sqlite';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { lit, q } from '@meitheal/query';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { commands, runCli, startRunner, type RunningRunner } from '../src/index.js';
import { lookupHttpRoute } from '../src/apps/app-http-routes.js';
import { httpCall, type Json } from './http-helpers.js';
import {
  activateApp,
  buildFixtureArtifact,
  makeTmpDir,
  placeArtifact,
  writeAppProject,
} from './exec-helpers.js';

const T = 'tbl_note';
const [ID, BODY] = ['fld_id', 'fld_body'] as const;
const notesSchemaIr = canonicalizeSchema(
  defineSchema({
    id: 'notes.schema',
    version: '1.0.0',
    tables: {
      notes: table('notes', {
        id: T,
        primaryKey: [ID],
        fields: { id: t.text({ id: ID }), body: t.text({ id: BODY }) },
      }),
    },
  }),
);

const FN = (id: string, header = ''): string => `${header}
import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
export const fn = defineFunction({
  id: '${id}',
  version: '1.0.0',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  access: { grants: [] },
  requires: [{ id: 'log' }],
  handler: () => ({ ok: true }),
});
`;

const NOTE_ROUTE = (id: string, header: string): string => `${header}
export const metadata = { id: '${id}', version: '1.0.0' };
export async function GET(ctx, request) {
  const result = await ctx.db('notes', 'notes.schema').execute({
    op: 'findById',
    table: 'tbl_note',
    id: { type: 'text', value: request.params.noteId },
  });
  const row = result && result.kind === 'row' ? result.row : null;
  return { status: 200, body: { note: row ? String(row.fld_body ?? '') : null } };
}
`;

const APP = {
  'app.ts': `import { defineApp } from '@meitheal/manifest';
import { defineSchema, table, t } from '@meitheal/schema';
const notesSchema = defineSchema({
  id: 'notes.schema',
  version: '1.0.0',
  tables: {
    notes: table('notes', {
      id: 'tbl_note',
      primaryKey: ['fld_id'],
      fields: {
        id: t.text({ id: 'fld_id' }),
        body: t.text({ id: 'fld_body' }),
      },
    }),
  },
});
export const app = defineApp({
  id: 'crm',
  name: 'CRM',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'log' }, { id: 'cache' }, { id: 'apps' }, { id: 'db' }],
  schemas: [notesSchema],
  functions: [],
  grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
  'backend.ts': `export const handlers = {};\n`,
  'functions/open-ping.ts': FN('crm.open-ping', '"use no-auth";'),
  'functions/keyed-ping.ts': FN('crm.keyed-ping', '"use api-key";'),
  'functions/other-ping.ts': FN('crm.other-ping', '"use api-key";'),
  'functions/session-ping.ts': FN('crm.session-ping'),
  'api/v1/customers/route.ts': `export const metadata = { id: 'customers.list', version: '1.0.0' };
export async function GET(ctx, request) {
  await ctx.cache.set('seen', request.query, { ttlSeconds: 60 });
  return { customers: [], serviceId: ctx.auth.serviceId, userId: ctx.auth.userId };
}
export async function POST(ctx, request) {
  return {
    status: 201,
    headers: { 'x-created': '1', 'set-cookie': 'evil=1', 'content-security-policy': 'x', 'X-Custom': 'v' },
    body: { echoed: request.body, ct: request.headers['content-type'], hasAuth: 'authorization' in request.headers },
  };
}
`,
  'api/v1/customers/[customerId]/route.ts': `export const metadata = { id: 'customers.get', version: '1.0.0' };
export async function GET(ctx, request) {
  return { status: 200, body: { id: request.params.customerId, q: request.query.q ?? null, path: request.path } };
}
`,
  'api/v1/health/route.ts': `"use no-auth";
export const metadata = { id: 'health.http', version: '1.0.0' };
export async function GET(ctx) {
  return { ok: true, serviceId: ctx.auth.serviceId, userId: ctx.auth.userId };
}
export async function PUT(ctx) {
  await ctx.apps.call('anything', {});
  return { ok: true };
}
`,
  'api/v1/web/route.ts': `"use session";
export const metadata = { id: 'web.http', version: '1.0.0' };
export async function GET(ctx) {
  return { userId: ctx.auth.userId };
}
export async function POST(ctx, request) {
  return { userId: ctx.auth.userId, got: request.body };
}
`,
  'api/v1/notes/[noteId]/route.ts': NOTE_ROUTE('notes.get', ''),
  'api/v1/public-notes/[noteId]/route.ts': NOTE_ROUTE('notes.public', '"use no-auth";'),
  'api/v1/raw/route.ts': `export const metadata = { id: 'raw.http', version: '1.0.0' };
export async function GET() {
  return new Response('hello', { status: 202, headers: { 'x-raw': 'yes' } });
}
export async function POST() {
  return { status: 200, headers: { 'content-type': 'text/html' }, body: '<script>1</script>' };
}
`,
};

const GRANTS = [
  { resource: 'db/notes/table/tbl_note', operations: ['read'] as const },
  { resource: 'function/crm.open-ping', operations: ['invoke'] as const },
  { resource: 'function/crm.keyed-ping', operations: ['invoke'] as const },
  { resource: 'function/crm.other-ping', operations: ['invoke'] as const },
  { resource: 'function/crm.session-ping', operations: ['invoke'] as const },
];

let artifact: Awaited<ReturnType<typeof buildFixtureArtifact>>;

beforeAll(async () => {
  const dir = makeTmpDir('http-build');
  const projectDir = join(dir, 'crm');
  writeAppProject(projectDir, APP);
  artifact = await buildFixtureArtifact(projectDir);
}, 120_000);

describe('lookupHttpRoute', () => {
  const route = (path: string, methods: string[], id = path) => ({
    id,
    version: '1.0.0',
    path,
    methods,
    authMode: 'api-key' as const,
    relPath: 'x',
  });
  const routes = [
    route('/v1/customers', ['GET', 'POST'], 'list'),
    route('/v1/customers/:id', ['GET'], 'get'),
    route('/v1/customers/me', ['GET'], 'me'),
    route('/', ['GET'], 'root'),
  ];

  it('prefers static segments, extracts decoded params, normalizes one trailing slash', () => {
    expect(lookupHttpRoute(routes, 'GET', '/v1/customers/me')).toMatchObject({
      kind: 'match',
      match: { route: { id: 'me' }, params: {} },
    });
    expect(lookupHttpRoute(routes, 'GET', '/v1/customers/a%20b/')).toMatchObject({
      kind: 'match',
      match: { route: { id: 'get' }, params: { id: 'a b' } },
    });
    expect(lookupHttpRoute(routes, 'GET', '/')).toMatchObject({
      kind: 'match',
      match: { route: { id: 'root' } },
    });
  });

  it('reports method-not-allowed and not-found; rejects empty/bad segments', () => {
    expect(lookupHttpRoute(routes, 'DELETE', '/v1/customers')).toEqual({
      kind: 'method-not-allowed',
      allow: ['GET', 'POST'],
    });
    expect(lookupHttpRoute(routes, 'GET', '/v1/nope')).toEqual({ kind: 'not-found' });
    expect(lookupHttpRoute(routes, 'GET', '/v1//customers')).toEqual({ kind: 'not-found' });
    expect(lookupHttpRoute(routes, 'GET', '/v1/customers/%E0%A4%A')).toEqual({
      kind: 'not-found',
    });
  });
});

describe('ADR-0013 runner wiring', () => {
  let root: string;
  let runner: RunningRunner;
  let adminKey: string;
  let ownerId: string;
  let session: { cookie: string; csrf: string };

  const admin = (method: string, path: string, body?: unknown) =>
    httpCall(runner.port, method, path, {
      body,
      headers: { authorization: `Bearer ${adminKey}` },
    });
  const app = (
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: unknown,
  ) => httpCall(runner.port, method, `/api/apps/crm${path}`, { headers, body });
  const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

  async function mint(
    scopes: { routes?: string[]; functions?: string[] },
    name = 'test-key',
  ): Promise<{ id: string; secret: string; principalId: string }> {
    const res = await admin('POST', '/_admin/api-keys', { appId: 'crm', name, scopes });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return {
      id: res.body.data.key.id as string,
      secret: res.body.data.secret as string,
      principalId: res.body.data.key.principalId as string,
    };
  }

  beforeEach(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'app-http-'));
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
      approvedGrants: GRANTS.map((g) => ({ ...g, operations: [...g.operations] })),
    });
    db.close();

    runner = await startRunner({ root, shutdownGraceMs: 500, testMode: true, shellDir: shell });
    adminKey = readFileSync(adminKeyPath(paths), 'utf8').trim();

    const ex = await admin('POST', '/_admin/exchange', {});
    ownerId = ex.body.data.userId as string;
    const login = await httpCall(runner.port, 'POST', '/auth/exchange', {
      headers: { origin: runner.url },
      body: { code: ex.body.data.code },
    });
    session = {
      cookie: (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!,
      csrf: login.body.data.csrfToken as string,
    };
  });

  afterEach(async () => {
    await runner.stop('test-cleanup');
    rmSync(join(root, '..'), { recursive: true, force: true });
  });

  it('records route metadata in the installed manifest', () => {
    expect(artifact.manifest.httpRoutes?.map((r) => [r.id, r.authMode]).sort()).toEqual([
      ['customers.get', 'api-key'],
      ['customers.list', 'api-key'],
      ['health.http', 'none'],
      ['notes.get', 'api-key'],
      ['notes.public', 'none'],
      ['raw.http', 'api-key'],
      ['web.http', 'session'],
    ]);
  });

  describe('api-key routes', () => {
    it('serves GET with a valid scoped key, identity derived from the key', async () => {
      const key = await mint({ routes: ['customers.list'] });
      const res = await app('GET', '/v1/customers', bearer(key.secret));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ customers: [], serviceId: key.principalId, userId: null });
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(String(res.headers['content-type'])).toContain('application/json');
      expect(res.headers['x-correlation-id']).toMatch(/^cor_/);
    });

    it('rejects missing, malformed, unknown and revoked keys with 401', async () => {
      const key = await mint({ routes: ['*'] });
      expect((await app('GET', '/v1/customers')).status).toBe(401);
      expect((await app('GET', '/v1/customers', bearer('pak_short'))).status).toBe(401);
      expect((await app('GET', '/v1/customers', bearer(`pak_${'A'.repeat(43)}`))).status).toBe(401);
      expect((await app('GET', '/v1/customers', { authorization: key.secret })).status).toBe(401);
      expect((await app('GET', '/v1/customers', bearer(key.secret))).status).toBe(200);

      const revoked = await admin('POST', '/_admin/api-keys/revoke', { keyId: key.id });
      expect(revoked.status).toBe(200);
      const after = await app('GET', '/v1/customers', bearer(key.secret));
      expect(after.status).toBe(401);
      expect(after.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('enforces key scope and app binding (403)', async () => {
      const onlyGet = await mint({ routes: ['customers.get'] });
      const denied = await app('GET', '/v1/customers', bearer(onlyGet.secret));
      expect(denied.status).toBe(403);
      expect((await app('GET', '/v1/customers/c1', bearer(onlyGet.secret))).status).toBe(200);

      const fnOnly = await mint({ functions: ['crm.keyed-ping'] });
      expect((await app('GET', '/v1/customers', bearer(fnOnly.secret))).status).toBe(403);

      // A syntactically valid key minted for another app never works on `crm`.
      const paths = workspacePaths(root);
      const { db } = openControlDb(paths.controlDb);
      const foreign = createApiKey(db, {
        appId: 'other-app',
        name: 'foreign',
        createdBy: 'usr_test',
        scopes: { routes: ['*'] },
      });
      db.close();
      expect((await app('GET', '/v1/customers', bearer(foreign.secret))).status).toBe(403);
    });

    it('passes path params, query and bounded JSON body; filters credentials and unsafe headers', async () => {
      const key = await mint({ routes: ['*'] });
      const got = await app('GET', '/v1/customers/c-42?q=a&q=b', bearer(key.secret));
      expect(got.body).toEqual({ id: 'c-42', q: ['a', 'b'], path: '/v1/customers/c-42' });
      const single = await app('GET', '/v1/customers/c%2F7?q=z', bearer(key.secret));
      expect(single.body).toMatchObject({ id: 'c/7', q: 'z' });

      const posted = await app('POST', '/v1/customers', bearer(key.secret), { name: 'Ada' });
      expect(posted.status).toBe(201);
      expect(posted.body).toEqual({
        echoed: { name: 'Ada' },
        ct: 'application/json',
        hasAuth: false,
      });
      expect(posted.headers['x-created']).toBe('1');
      expect(posted.headers['x-custom']).toBe('v');
      expect(posted.headers['set-cookie']).toBeUndefined();
      expect(posted.headers['content-security-policy']).toContain("default-src 'none'");
    });

    it('supports Web Response returns; refuses unsafe content types', async () => {
      const key = await mint({ routes: ['*'] });
      const raw = await httpCall(runner.port, 'GET', '/api/apps/crm/v1/raw', {
        headers: bearer(key.secret),
      });
      expect(raw.status).toBe(202);
      expect(raw.body).toBe('hello');
      expect(raw.headers['x-raw']).toBe('yes');
      const html = await app('POST', '/v1/raw', bearer(key.secret), {});
      expect(html.status).toBe(500);
    });

    it('returns 404/405 for unmatched routes, unknown apps and bad content types', async () => {
      const key = await mint({ routes: ['*'] });
      expect((await app('GET', '/v1/nope', bearer(key.secret))).status).toBe(404);
      const wrongMethod = await app('DELETE', '/v1/customers', bearer(key.secret));
      expect(wrongMethod.status).toBe(405);
      expect(wrongMethod.headers['allow']).toBe('GET, POST');
      const unknownApp = await httpCall(runner.port, 'GET', '/api/apps/nope/v1/customers', {
        headers: bearer(key.secret),
      });
      expect(unknownApp.status).toBe(404);
      const badType = await httpCall(runner.port, 'POST', '/api/apps/crm/v1/customers', {
        headers: { ...bearer(key.secret), 'content-type': 'application/xml' },
        raw: '<a/>',
      });
      expect(badType.status).toBe(400);
      // The `/api/apps` shell routes are not shadowed (no `/` after the app id ⇒ not a mount).
      expect((await httpCall(runner.port, 'GET', '/api/apps/info')).status).not.toBe(404);
    });

    it('records lastUsedAt, audits, and never leaks the secret via list or logs', async () => {
      const key = await mint({ routes: ['*'] }, 'audit-key');
      await app('GET', '/v1/customers', bearer(key.secret));
      await app('GET', '/v1/customers', bearer(`pak_${'B'.repeat(43)}`));
      const list = await admin('GET', '/_admin/api-keys?app=crm');
      expect(list.status).toBe(200);
      const listed = list.body.data.keys.find((k: Json) => k.id === key.id);
      expect(listed.lastUsedAt).not.toBeNull();
      expect(JSON.stringify(list.body)).not.toContain(key.secret);
      expect(JSON.stringify(list.body)).not.toContain('key_hash');

      const { db } = openControlDb(workspacePaths(root).controlDb);
      const rows = db
        .prepare(
          `SELECT actor_kind, actor_id, action, outcome, details_json FROM audit_records
           WHERE action LIKE 'app.http%' OR action LIKE 'api_key.%' ORDER BY seq`,
        )
        .all() as Array<Record<string, string>>;
      db.close();
      const actions = rows.map((r) => `${r['action']}:${r['outcome']}`);
      expect(actions).toContain('api_key.create:success');
      expect(actions).toContain('app.http.invoke:success');
      expect(actions).toContain('app.http.denied:denied');
      expect(JSON.stringify(rows)).not.toContain(key.secret);
      const invoke = rows.find((r) => r['action'] === 'app.http.invoke')!;
      expect(invoke['actor_kind']).toBe('service');
      expect(invoke['actor_id']).toBe(key.principalId);

      const log = readFileSync(join(root, '.platform', 'logs', 'runner.log'), 'utf8');
      expect(log).not.toContain(key.secret);
    });

    it('rejects scopes naming routes or functions the app does not declare; requires some scope', async () => {
      const bad = await admin('POST', '/_admin/api-keys', {
        appId: 'crm',
        name: 'x',
        scopes: { routes: ['no.such.route'] },
      });
      expect(bad.status).toBe(422);
      const empty = await admin('POST', '/_admin/api-keys', {
        appId: 'crm',
        name: 'x',
        scopes: {},
      });
      expect(empty.status).toBe(422);
      const notInstalled = await admin('POST', '/_admin/api-keys', {
        appId: 'ghost',
        name: 'x',
        scopes: { routes: ['*'] },
      });
      expect(notInstalled.status).toBe(404);
      // Browsers can never manage keys.
      const browser = await httpCall(runner.port, 'POST', '/_admin/api-keys', {
        headers: { ...bearer(adminKey), origin: runner.url },
        body: { appId: 'crm', name: 'x', scopes: { routes: ['*'] } },
      });
      expect(browser.status).toBe(403);
    });
  });

  describe('none and session routes', () => {
    it('serves `use no-auth` routes without a key, as an anonymous actor, with an audit trail', async () => {
      const res = await app('GET', '/v1/health');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ ok: true, serviceId: null, userId: null });
      // Credentials presented to a public route are ignored, never elevated.
      const withKey = await app('GET', '/v1/health', bearer('pak_whatever'));
      expect(withKey.status).toBe(200);
      expect(withKey.body.serviceId).toBeNull();

      const { db } = openControlDb(workspacePaths(root).controlDb);
      const row = db
        .prepare(
          `SELECT actor_kind, actor_id, outcome FROM audit_records WHERE action = 'app.http.anonymous'`,
        )
        .get() as Record<string, string | null>;
      db.close();
      expect(row).toMatchObject({ actor_kind: 'system', actor_id: null, outcome: 'success' });
    });

    it('denies apps.call from anonymous callers', async () => {
      const res = await app('PUT', '/v1/health', {}, {});
      expect(res.status).toBe(403);
    });

    it('requires a session (cookie, Origin + CSRF for writes) on `use session` routes', async () => {
      const key = await mint({ routes: ['*'] });
      expect((await app('GET', '/v1/web')).status).toBe(401);
      // An API key is not a session.
      expect((await app('GET', '/v1/web', bearer(key.secret))).status).toBe(401);

      const ok = await app('GET', '/v1/web', { cookie: session.cookie });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(ok.body).toEqual({ userId: ownerId });

      const noCsrf = await app(
        'POST',
        '/v1/web',
        { cookie: session.cookie, origin: runner.url },
        { a: 1 },
      );
      expect(noCsrf.status).toBe(403);
      const badOrigin = await app(
        'POST',
        '/v1/web',
        { cookie: session.cookie, origin: 'http://evil.example', 'x-csrf-token': session.csrf },
        { a: 1 },
      );
      expect(badOrigin.status).toBe(403);
      const posted = await app(
        'POST',
        '/v1/web',
        { cookie: session.cookie, origin: runner.url, 'x-csrf-token': session.csrf },
        { a: 1 },
      );
      expect(posted.status).toBe(200);
      expect(posted.body).toEqual({ userId: ownerId, got: { a: 1 } });
    });
  });

  describe('POST /api/functions/invoke authMode enforcement', () => {
    const invoke = (headers: Record<string, string>, contractId: string) =>
      httpCall(runner.port, 'POST', '/api/functions/invoke', {
        headers,
        body: { contractId, input: {} },
      });
    const sessionHeaders = () => ({
      cookie: session.cookie,
      origin: runner.url,
      'x-csrf-token': session.csrf,
    });

    it('authMode none skips session/CSRF but stays anonymous and audited', async () => {
      const res = await invoke({}, 'crm.open-ping');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data.output).toEqual({ ok: true });

      const { db } = openControlDb(workspacePaths(root).controlDb);
      const row = db
        .prepare(
          `SELECT actor_kind, actor_id, outcome FROM audit_records WHERE action = 'function.invoke.anonymous'`,
        )
        .get() as Record<string, string | null>;
      db.close();
      expect(row).toMatchObject({ actor_kind: 'system', actor_id: null, outcome: 'success' });
    });

    it('authMode none rejects the testMode persona override', async () => {
      const res = await httpCall(runner.port, 'POST', '/api/functions/invoke', {
        body: { contractId: 'crm.open-ping', input: {}, as: ownerId },
      });
      expect(res.status).toBe(400);
    });

    it('authMode api-key requires a Bearer key scoped to that function (and its app)', async () => {
      expect((await invoke({}, 'crm.keyed-ping')).status).toBe(401);
      expect((await invoke(bearer('pak_nope'), 'crm.keyed-ping')).status).toBe(401);
      // A session is not an API key for an api-key function.
      expect((await invoke(sessionHeaders(), 'crm.keyed-ping')).status).toBe(401);

      const scoped = await mint({ functions: ['crm.keyed-ping'] });
      const ok = await invoke(bearer(scoped.secret), 'crm.keyed-ping');
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(ok.body.data.output).toEqual({ ok: true });
      // Scoped to another function ⇒ 403; route-only key ⇒ 403.
      expect((await invoke(bearer(scoped.secret), 'crm.other-ping')).status).toBe(403);
      const routeOnly = await mint({ routes: ['*'] });
      expect((await invoke(bearer(routeOnly.secret), 'crm.keyed-ping')).status).toBe(403);

      await admin('POST', '/_admin/api-keys/revoke', { keyId: scoped.id });
      expect((await invoke(bearer(scoped.secret), 'crm.keyed-ping')).status).toBe(401);
    });

    it('authMode session/absent keeps the current behaviour', async () => {
      expect((await invoke({}, 'crm.session-ping')).status).toBe(401);
      const key = await mint({ functions: ['crm.keyed-ping'] });
      expect((await invoke(bearer(key.secret), 'crm.session-ping')).status).toBe(401);
      const ok = await invoke(sessionHeaders(), 'crm.session-ping');
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      // Unknown function without credentials stays 401 (no existence oracle).
      expect((await invoke({}, 'crm.does-not-exist')).status).toBe(401);
    });
  });

  describe('ctx.db for non-session callers', () => {
    async function setupNotes(): Promise<void> {
      expect((await admin('POST', '/_admin/databases', { alias: 'notes' })).status).toBe(201);
      expect(
        (await admin('POST', '/_admin/schemas/publish', { definition: notesSchemaIr })).status,
      ).toBe(201);
      expect(
        (
          await admin('POST', '/_admin/schemas/deploy', {
            database: 'notes',
            schemaId: 'notes.schema',
            version: '1.0.0',
          })
        ).status,
      ).toBe(201);
      const created = await httpCall(runner.port, 'POST', '/api/data/query', {
        headers: { cookie: session.cookie, origin: runner.url, 'x-csrf-token': session.csrf },
        body: {
          database: 'notes',
          schemaId: 'notes.schema',
          query: q.create(T, { [ID]: lit.text('n1'), [BODY]: lit.text('hello-from-db') }),
        },
      });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
    }

    it('service principal ∩ installation grants: default deny until a service grant exists', async () => {
      await setupNotes();
      const key = await mint({ routes: ['notes.get'] });
      const before = await app('GET', '/v1/notes/n1', bearer(key.secret));
      expect(before.status, JSON.stringify(before.body)).toBe(403);

      const grant = await admin('POST', '/_admin/grants', {
        subjectKind: 'service',
        subjectId: key.principalId,
        resource: 'db/notes/table/tbl_note',
        operations: ['read'],
      });
      expect(grant.status, JSON.stringify(grant.body)).toBe(201);
      const after = await app('GET', '/v1/notes/n1', bearer(key.secret));
      expect(after.status, JSON.stringify(after.body)).toBe(200);
      expect(after.body).toEqual({ note: 'hello-from-db' });

      // Revoking the key disables its principal: grants no longer help.
      await admin('POST', '/_admin/api-keys/revoke', { keyId: key.id });
      expect((await app('GET', '/v1/notes/n1', bearer(key.secret))).status).toBe(401);
    });

    it('anonymous routes use installation grants only (approved read works; nothing more)', async () => {
      await setupNotes();
      const res = await app('GET', '/v1/public-notes/n1');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({ note: 'hello-from-db' });
    });
  });

  describe('platform api-key CLI', () => {
    async function cli(args: string[]) {
      let out = '';
      let err = '';
      const code = await runCli([...args, '--workspace', root], commands, {
        stdout: (t) => (out += t),
        stderr: (t) => (err += t),
        cwd: () => root,
        env: {},
      });
      return { code, out, err };
    }

    it('create (secret once + stderr warning) → list (no secret) → revoke; secret works then stops', async () => {
      const created = await cli([
        'api-key',
        'create',
        '--app',
        'crm',
        '--name',
        'cli-key',
        '--scope-route',
        'customers.list',
        '--scope-route',
        'customers.get',
        '--scope-function',
        'crm.keyed-ping',
        '--json',
      ]);
      expect(created.code, created.out + created.err).toBe(0);
      expect(created.err).toMatch(/shown ONCE/);
      const data = JSON.parse(created.out).data as { key: Json; secret: string };
      expect(data.secret).toMatch(/^pak_/);
      expect(data.key.scopes).toEqual({
        routes: ['customers.get', 'customers.list'],
        functions: ['crm.keyed-ping'],
      });

      expect((await app('GET', '/v1/customers', bearer(data.secret))).status).toBe(200);
      expect((await invoke(data.secret)).status).toBe(200);

      const listed = await cli(['api-key', 'list', '--app', 'crm']);
      expect(listed.code).toBe(0);
      expect(listed.out).toContain(data.key.id);
      expect(listed.out).not.toContain(data.secret);
      const listedJson = await cli(['api-key', 'list', '--app', 'crm', '--json']);
      expect(listedJson.out).not.toContain(data.secret);

      const revoked = await cli(['api-key', 'revoke', data.key.id]);
      expect(revoked.code, revoked.out + revoked.err).toBe(0);
      expect((await app('GET', '/v1/customers', bearer(data.secret))).status).toBe(401);
      expect((await invoke(data.secret)).status).toBe(401);
      expect((await cli(['api-key', 'revoke', 'key_missing'])).code).toBe(1);
    });

    it('requires --app, --name and at least one scope (usage errors)', async () => {
      expect((await cli(['api-key', 'create', '--name', 'x', '--scope-route', '*'])).code).toBe(2);
      expect((await cli(['api-key', 'create', '--app', 'crm', '--scope-route', '*'])).code).toBe(2);
      expect((await cli(['api-key', 'create', '--app', 'crm', '--name', 'x'])).code).toBe(2);
      expect((await cli(['api-key', 'list'])).code).toBe(2);
    });

    function invoke(secret: string) {
      return httpCall(runner.port, 'POST', '/api/functions/invoke', {
        headers: bearer(secret),
        body: { contractId: 'crm.keyed-ping', input: {} },
      });
    }
  });
});
