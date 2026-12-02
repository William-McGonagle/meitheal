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
  dir = mkdtempSync(join(tmpdir(), 'apps-shell-'));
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
    id: 'shell-app',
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
  return (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!;
}

const api = (path: string, cookie: string) =>
  httpCall(runner.port, 'GET', path, { headers: { cookie } });

describe('apps/releases shell APIs', () => {
  it('owner and developer can read apps and releases; member/viewer cannot', async () => {
    for (const role of [undefined, 'developer'] as const) {
      const cookie = await cookieFor(role);
      const apps = await api('/api/apps', cookie);
      expect(apps.status, String(role)).toBe(200);
      expect(apps.body.data.apps[0].appId).toBe('shell-app');
      const info = await api('/api/apps/info?id=shell-app', cookie);
      expect(info.status).toBe(200);
      const releases = await api('/api/releases', cookie);
      expect(releases.status).toBe(200);
      expect(releases.body.data.releases.length).toBeGreaterThan(0);
      const from = releases.body.data.releases[0].releaseId as string;
      const diff = await api(`/api/releases/diff?from=${from}&to=${from}`, cookie);
      expect(diff.status).toBe(200);
    }
    for (const role of ['member', 'viewer']) {
      const cookie = await cookieFor(role);
      for (const path of ['/api/apps', '/api/apps/info?id=shell-app', '/api/releases']) {
        expect((await api(path, cookie)).status, `${role} ${path}`).toBe(403);
      }
    }
  });

  it('reports apps capability as available', async () => {
    const caps = await httpCall(runner.port, 'POST', '/rpc/capabilities', { body: {} });
    const list =
      (caps.body.value?.capabilities as Array<{ id: string; status: string }> | undefined) ??
      (caps.body.data?.capabilities as Array<{ id: string; status: string }> | undefined) ??
      [];
    const apps = list.find((c) => c.id === 'apps');
    expect(apps?.status).toBe('available');
  });

  it('validates apps info and release diff params', async () => {
    const cookie = await cookieFor();
    expect((await api('/api/apps/info', cookie)).status).toBe(422);
    expect((await api('/api/apps/info?id=missing', cookie)).status).toBe(404);
    expect((await api('/api/releases/diff?from=a', cookie)).status).toBe(422);
    expect((await httpCall(runner.port, 'GET', '/api/apps')).status).toBe(401);
  });
});
