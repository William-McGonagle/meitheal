import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';
import { buildAppManifest, writeFixtureArtifact } from './artifact-fixture.js';
import { httpCall } from './http-helpers.js';

let dir: string;
let runner: RunningRunner;
let key: string;
let root: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fn-shell-'));
  root = join(dir, 'ws');
  initWorkspace(root);
  const shell = join(dir, 'shell');
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<title>s</title>');
  runner = await startRunner({ root, shutdownGraceMs: 300, testMode: true, shellDir: shell });
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  await admin('POST', '/_admin/databases', { alias: 'notes' });
  const schema = canonicalizeSchema(
    defineSchema({
      id: 'notes.notes',
      version: '1.0.0',
      tables: {
        notes: table('notes', {
          id: 'tbl_note',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
            content: t.text({ id: 'fld_content' }),
          },
        }),
      },
    }),
  );
  const { manifest, schemas } = await buildAppManifest({
    id: 'shell-fn-app',
    version: '1.0.0',
    schema,
    grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
  });
  const art = join(dir, 'art');
  mkdirSync(art);
  await writeFixtureArtifact({ outDir: art, manifest, schemas });
  const imp = await admin('POST', '/_admin/apps/import', { path: art });
  const plan = await admin('POST', '/_admin/apps/plan', {
    artifactDigest: imp.body.data.digest,
  });
  await admin('POST', '/_admin/apps/apply', {
    artifactDigest: imp.body.data.digest,
    planDigest: plan.body.data.plan.digest,
    approval: {
      approvedGrants: plan.body.data.plan.grants.map(
        (g: { resource: string; operations: string[] }) => ({
          resource: g.resource,
          operations: g.operations,
        }),
      ),
      approvedSchemas: plan.body.data.plan.schemaDeployments
        .filter((d: { needsApproval: boolean; blocked: boolean }) => d.needsApproval && !d.blocked)
        .map((d: { schemaId: string; toVersion: string; databaseAlias: string }) => ({
          schemaId: d.schemaId,
          toVersion: d.toVersion,
          databaseAlias: d.databaseAlias,
        })),
      trustedArtifactDigest: imp.body.data.digest,
    },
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
  return {
    cookie: (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!,
    csrf: login.body.data.csrfToken as string,
    userId: login.body.data.user.id as string,
  };
}

const api = (path: string, cookie: string) =>
  httpCall(runner.port, 'GET', path, { headers: { cookie } });

describe('functions shell APIs', () => {
  it('owner and developer can list/info/logs; member/viewer cannot', async () => {
    for (const role of [undefined, 'developer'] as const) {
      const { cookie } = await cookieFor(role);
      const list = await api('/api/functions', cookie);
      expect(list.status, String(role)).toBe(200);
      expect(list.body.data.testMode).toBe(true);
      expect(Array.isArray(list.body.data.functions)).toBe(true);
      const first = list.body.data.functions[0] as { contractId: string } | undefined;
      if (first) {
        const info = await api(
          `/api/functions/info?id=${encodeURIComponent(first.contractId)}`,
          cookie,
        );
        expect(info.status).toBe(200);
        expect(info.body.data.function.contractId).toBe(first.contractId);
        expect(info.body.data.function.inputSchemaFull).toBeTruthy();
      }
      const logs = await api('/api/function-logs?limit=10', cookie);
      expect(logs.status).toBe(200);
      expect(Array.isArray(logs.body.data.logs)).toBe(true);
    }
    for (const role of ['member', 'viewer']) {
      const { cookie } = await cookieFor(role);
      for (const path of ['/api/functions', '/api/functions/info?id=x', '/api/function-logs']) {
        expect((await api(path, cookie)).status, `${role} ${path}`).toBe(403);
      }
    }
  });

  it('rejects persona selection outside the signed-in user when not in testMode path is covered by as deny', async () => {
    // This runner is testMode:true — persona is allowed. Non-testMode is asserted via admin path parity:
    // invoking as another user without testMode is denied (same rule as shell).
    const { cookie, csrf, userId } = await cookieFor();
    const member = (await admin('POST', '/_admin/users', { displayName: 'Mem', role: 'member' }))
      .body.data.user.id as string;
    expect(member).not.toBe(userId);
    // Owner may invoke as member in testMode (policy still applies to the persona).
    const res = await httpCall(runner.port, 'POST', '/api/functions/invoke', {
      headers: { cookie, origin: runner.url, 'x-csrf-token': csrf },
      body: { contractId: 'missing.fn', input: {}, as: member },
    });
    // Either NOT_FOUND (no such function) or PERMISSION_DENIED — but not "as denied"
    expect(res.status).not.toBe(401);
    expect(res.body.error?.message ?? '').not.toMatch(/only available in test mode/i);
  });

  it('reports functions capability as available', async () => {
    const caps = await httpCall(runner.port, 'POST', '/rpc/capabilities', { body: {} });
    const list =
      (caps.body.value?.capabilities as Array<{ id: string; status: string }> | undefined) ??
      (caps.body.data?.capabilities as Array<{ id: string; status: string }> | undefined) ??
      [];
    const fn = list.find((c) => c.id === 'functions');
    expect(fn?.status).toBe('available');
  });

  it('validates functions info params', async () => {
    const { cookie } = await cookieFor();
    expect((await api('/api/functions/info', cookie)).status).toBe(422);
    expect((await api('/api/functions/info?id=missing.fn', cookie)).status).toBe(404);
    expect((await httpCall(runner.port, 'GET', '/api/functions')).status).toBe(401);
  });
});

describe('persona rule (non-testMode)', () => {
  it('denies as= on /api/functions/invoke when testMode is false', async () => {
    const local = mkdtempSync(join(tmpdir(), 'fn-notest-'));
    const ws = join(local, 'ws');
    initWorkspace(ws);
    const shell = join(local, 'shell');
    mkdirSync(shell);
    writeFileSync(join(shell, 'index.html'), '<title>s</title>');
    const r = await startRunner({
      root: ws,
      shutdownGraceMs: 300,
      testMode: false,
      shellDir: shell,
    });
    try {
      const k = readFileSync(adminKeyPath(workspacePaths(ws)), 'utf8').trim();
      const adminCall = (method: string, path: string, body?: unknown) =>
        httpCall(r.port, method, path, { body, headers: { authorization: `Bearer ${k}` } });
      const ex = await adminCall('POST', '/_admin/exchange', {});
      const login = await httpCall(r.port, 'POST', '/auth/exchange', {
        headers: { origin: r.url },
        body: { code: ex.body.data.code },
      });
      const cookie = (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!;
      const csrf = login.body.data.csrfToken as string;
      const member = (
        await adminCall('POST', '/_admin/users', { displayName: 'M', role: 'member' })
      ).body.data.user.id as string;
      const res = await httpCall(r.port, 'POST', '/api/functions/invoke', {
        headers: { cookie, origin: r.url, 'x-csrf-token': csrf },
        body: { contractId: 'notes.echo', input: { msg: 'x' }, as: member },
      });
      expect(res.status).toBe(403);
      expect(String(res.body.error?.message ?? '')).toMatch(/test mode/i);
    } finally {
      await r.stop('cleanup');
      rmSync(local, { recursive: true, force: true });
    }
  });
});
