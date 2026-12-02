import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';
import { buildAppManifest, writeFixtureArtifact } from './artifact-fixture.js';
import { httpCall } from './http-helpers.js';

const temps: string[] = [];
const runners: RunningRunner[] = [];

afterEach(async () => {
  while (runners.length > 0) {
    const r = runners.pop();
    if (r) await r.stop('test-cleanup').catch(() => undefined);
  }
  while (temps.length > 0) {
    const d = temps.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'aru-'));
  temps.push(dir);
  const root = join(dir, 'ws');
  const shell = join(dir, 'shell');
  initWorkspace(root);
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<t/>');
  const runner = await startRunner({ root, shutdownGraceMs: 300, testMode: true, shellDir: shell });
  runners.push(runner);
  const key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  const admin = (method: string, path: string, body?: unknown) =>
    httpCall(runner.port, method, path, { body, headers: { authorization: `Bearer ${key}` } });
  await admin('POST', '/_admin/databases', { alias: 'notes' });
  return { dir, root, runner, key, admin };
}

function schema(version = '1.0.0') {
  return canonicalizeSchema(
    defineSchema({
      id: 'notes.notes',
      version,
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
}

async function installApp(
  admin: (
    m: string,
    p: string,
    b?: unknown,
  ) => Promise<{
    status: number;
    body: {
      data: {
        digest?: string;
        plan?: {
          digest: string;
          grants: Array<{ resource: string; operations: string[] }>;
          schemaDeployments: Array<{
            schemaId: string;
            toVersion: string;
            databaseAlias: string;
            needsApproval?: boolean;
            blocked?: boolean;
          }>;
        };
        releaseId?: string;
      };
    };
  }>,
  dir: string,
  id: string,
  version: string,
  grants = [{ resource: 'db/notes/table/tbl_note', operations: ['read'] as const }],
) {
  const { manifest, schemas } = await buildAppManifest({
    id,
    version,
    schema: schema(),
    grants: [...grants],
    functionId: `${id}.fn`,
  });
  const out = join(dir, `${id}-${version}`);
  mkdirSync(out, { recursive: true });
  await writeFixtureArtifact({ outDir: out, manifest, schemas });
  const imp = await admin('POST', '/_admin/apps/import', { path: out });
  const plan = await admin('POST', '/_admin/apps/plan', {
    kind: version === '1.0.0' ? 'install' : 'upgrade',
    artifactDigest: imp.body.data.digest,
  });
  const applied = await admin('POST', '/_admin/apps/apply', {
    kind: version === '1.0.0' ? 'install' : 'upgrade',
    artifactDigest: imp.body.data.digest,
    planDigest: plan.body.data.plan!.digest,
    approval: {
      approvedGrants: plan.body.data.plan!.grants.map((g) => ({
        resource: g.resource,
        operations: g.operations,
      })),
      approvedSchemas: plan.body.data
        .plan!.schemaDeployments.filter((d) => d.needsApproval && !d.blocked)
        .map((d) => ({
          schemaId: d.schemaId,
          toVersion: d.toVersion,
          databaseAlias: d.databaseAlias,
        })),
      trustedArtifactDigest: imp.body.data.digest,
    },
  });
  return { imp, plan, applied, out };
}

describe('app registry unit coverage', () => {
  it('lists empty apps and releases before install', async () => {
    const { admin } = await world();
    expect((await admin('GET', '/_admin/apps')).body.data.apps).toEqual([]);
    expect((await admin('GET', '/_admin/releases')).body.data.releases).toEqual([]);
  });

  it('info 404 for unknown app', async () => {
    const { admin } = await world();
    expect((await admin('GET', '/_admin/apps/info?id=nope')).status).toBe(404);
  });

  it('plan is blocked for missing function dependency', async () => {
    const { dir, admin } = await world();
    const { manifest, schemas } = await buildAppManifest({
      id: 'dep-app',
      version: '1.0.0',
      grants: [],
      dependsOnFunctions: [{ id: 'ghost.fn', range: '^1.0.0' }],
    });
    const out = join(dir, 'dep');
    mkdirSync(out, { recursive: true });
    await writeFixtureArtifact({ outDir: out, manifest, schemas });
    const imp = await admin('POST', '/_admin/apps/import', { path: out });
    const plan = await admin('POST', '/_admin/apps/plan', {
      artifactDigest: imp.body.data.digest,
    });
    expect(plan.body.data.ok).toBe(false);
    expect(
      plan.body.data.diagnostics.some((d: { code: string }) => d.code === 'MISSING_DEPENDENCY'),
    ).toBe(true);
  });

  it('upgrade without new grants does not require approval flags on plan', async () => {
    const { dir, admin } = await world();
    await installApp(admin, dir, 'up-app', '1.0.0');
    const second = await installApp(admin, dir, 'up-app', '1.1.0');
    expect(second.applied.status).toBe(201);
    const grants = second.plan.body.data.plan!.grants as Array<{ needsApproval?: boolean }>;
    const needing = grants.filter((g) => g.needsApproval);
    expect(needing).toHaveLength(0);
  });

  it('upgrade with new grant needsApproval true', async () => {
    const { dir, admin } = await world();
    await installApp(admin, dir, 'g-app', '1.0.0', [
      { resource: 'db/notes/table/tbl_note', operations: ['read'] },
    ]);
    const { manifest, schemas } = await buildAppManifest({
      id: 'g-app',
      version: '1.1.0',
      schema: schema(),
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read', 'delete'] }],
      functionId: 'g-app.fn',
    });
    const out = join(dir, 'g2');
    mkdirSync(out, { recursive: true });
    await writeFixtureArtifact({ outDir: out, manifest, schemas });
    const imp = await admin('POST', '/_admin/apps/import', { path: out });
    const plan = await admin('POST', '/_admin/apps/plan', {
      kind: 'upgrade',
      artifactDigest: imp.body.data.digest,
    });
    expect(plan.body.data.ok).toBe(true);
    expect(
      plan.body.data.plan.grants.some(
        (g: { needsApproval: boolean; operations: string[] }) =>
          g.needsApproval && g.operations.includes('delete'),
      ),
    ).toBe(true);
  });

  it('rollback plan reports compatibility', async () => {
    const { dir, admin } = await world();
    await installApp(admin, dir, 'rb-app', '1.0.0');
    const first = (await admin('GET', '/_admin/releases')).body.data.activeReleaseId as string;
    await installApp(admin, dir, 'rb-app', '1.1.0');
    const plan = await admin('POST', '/_admin/releases/plan', { kind: 'rollback', to: first });
    expect(plan.status).toBe(200);
    expect(plan.body.data.compatible).toBe(true);
    const rolled = await admin('POST', '/_admin/releases/rollback', { to: first });
    expect(rolled.status).toBe(200);
    expect(rolled.body.data.releaseId).toBe(first);
  });

  it('refuses rollback to active release', async () => {
    const { dir, admin } = await world();
    await installApp(admin, dir, 'same-app', '1.0.0');
    const active = (await admin('GET', '/_admin/releases')).body.data.activeReleaseId as string;
    const bad = await admin('POST', '/_admin/releases/rollback', { to: active });
    expect(bad.status).toBe(409);
  });

  it('idempotent re-import of the same artifact', async () => {
    const { dir, admin } = await world();
    const { manifest, schemas } = await buildAppManifest({
      id: 'idem',
      version: '1.0.0',
      schema: schema(),
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
    });
    const out = join(dir, 'idem');
    mkdirSync(out, { recursive: true });
    await writeFixtureArtifact({ outDir: out, manifest, schemas });
    const a = await admin('POST', '/_admin/apps/import', { path: out });
    const b = await admin('POST', '/_admin/apps/import', { path: out });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.body.data.digest).toBe(b.body.data.digest);
  });

  it('release apply alias works like rollback', async () => {
    const { dir, admin } = await world();
    await installApp(admin, dir, 'alias-app', '1.0.0');
    const first = (await admin('GET', '/_admin/releases')).body.data.activeReleaseId as string;
    await installApp(admin, dir, 'alias-app', '1.1.0');
    const applied = await admin('POST', '/_admin/releases/apply', { to: first });
    expect(applied.status).toBe(200);
    expect(applied.body.data.releaseId).toBe(first);
  });

  it('disable then enable restores active status', async () => {
    const { dir, admin } = await world();
    await installApp(admin, dir, 'de-app', '1.0.0');
    await admin('POST', '/_admin/apps/disable', { id: 'de-app' });
    expect((await admin('GET', '/_admin/apps')).body.data.apps[0].status).toBe('disabled');
    await admin('POST', '/_admin/apps/enable', { id: 'de-app' });
    expect((await admin('GET', '/_admin/apps')).body.data.apps[0].status).toBe('active');
  });

  it('two apps install independently', async () => {
    const { dir, admin } = await world();
    await installApp(admin, dir, 'a1', '1.0.0');
    const { manifest, schemas } = await buildAppManifest({
      id: 'a2',
      version: '1.0.0',
      schema: canonicalizeSchema(
        defineSchema({
          id: 'tasks.tasks',
          version: '1.0.0',
          tables: {
            tasks: table('tasks', {
              id: 'tbl_task',
              primaryKey: ['fld_id'],
              fields: {
                id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
                title: t.text({ id: 'fld_title' }),
              },
            }),
          },
        }),
      ),
      grants: [{ resource: 'db/tasks/table/tbl_task', operations: ['read'] }],
      functionId: 'a2.fn',
    });
    await admin('POST', '/_admin/databases', { alias: 'tasks' });
    const out = join(dir, 'a2');
    mkdirSync(out, { recursive: true });
    await writeFixtureArtifact({ outDir: out, manifest, schemas });
    const imp = await admin('POST', '/_admin/apps/import', { path: out });
    const plan = await admin('POST', '/_admin/apps/plan', {
      artifactDigest: imp.body.data.digest,
    });
    const applied = await admin('POST', '/_admin/apps/apply', {
      artifactDigest: imp.body.data.digest,
      planDigest: plan.body.data.plan!.digest,
      approval: {
        approvedGrants: (
          plan.body.data.plan!.grants as Array<{ resource: string; operations: string[] }>
        ).map((g) => ({
          resource: g.resource,
          operations: g.operations,
        })),
        approvedSchemas: plan.body.data
          .plan!.schemaDeployments.filter(
            (d: { needsApproval?: boolean; blocked?: boolean }) => d.needsApproval && !d.blocked,
          )
          .map((d: { schemaId: string; toVersion: string; databaseAlias: string }) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        trustedArtifactDigest: imp.body.data.digest,
      },
    });
    expect(applied.status).toBe(201);
    const apps = (await admin('GET', '/_admin/apps')).body.data.apps as Array<{ appId: string }>;
    expect(apps.map((a) => a.appId).sort()).toEqual(['a1', 'a2']);
  });

  it('cleanup without confirm is refused', async () => {
    const { admin } = await world();
    expect((await admin('POST', '/_admin/apps/cleanup', { id: 'x' })).status).toBe(422);
  });

  it('import missing path is 404', async () => {
    const { admin } = await world();
    expect((await admin('POST', '/_admin/apps/import', { path: '/no/such/artifact' })).status).toBe(
      404,
    );
  });

  it('plan without digest or app coords is 422', async () => {
    const { admin } = await world();
    expect((await admin('POST', '/_admin/apps/plan', { kind: 'install' })).status).toBe(422);
  });

  it('shell access permissions include apps and releases for owner', async () => {
    const { runner, admin } = await world();
    const ex = await admin('POST', '/_admin/exchange', {});
    const login = await httpCall(runner.port, 'POST', '/auth/exchange', {
      headers: { origin: runner.url },
      body: { code: ex.body.data.code },
    });
    const cookie = (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!;
    const access = await httpCall(runner.port, 'GET', '/api/access', { headers: { cookie } });
    expect(access.body.data.permissions).toEqual(
      expect.arrayContaining(['workspace/apps:read', 'workspace/releases:read']),
    );
  });

  it('persists across runner restart', async () => {
    const { dir, root, runner, admin } = await world();
    await installApp(admin, dir, 'persist-app', '1.0.0');
    const before = (await admin('GET', '/_admin/apps')).body.data;
    await runner.stop('restart');
    runners.pop();
    const shell = join(dir, 'shell');
    const runner2 = await startRunner({
      root,
      shutdownGraceMs: 300,
      testMode: true,
      shellDir: shell,
    });
    runners.push(runner2);
    const key2 = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
    const list = await httpCall(runner2.port, 'GET', '/_admin/apps', {
      headers: { authorization: `Bearer ${key2}` },
    });
    expect(list.body.data.apps).toHaveLength(1);
    expect(list.body.data.apps[0].appId).toBe('persist-app');
    expect(list.body.data.activeReleaseId).toBe(before.activeReleaseId);
  });

  it('uninstall then cleanup is audited path', async () => {
    const { dir, admin } = await world();
    await installApp(admin, dir, 'cu-app', '1.0.0');
    expect((await admin('POST', '/_admin/apps/uninstall', { id: 'cu-app' })).status).toBe(200);
    const early = await admin('POST', '/_admin/apps/cleanup', {
      id: 'cu-app',
      confirm: true,
    });
    expect(early.status).toBe(200);
  });

  it('enable unknown app is 404', async () => {
    const { admin } = await world();
    expect((await admin('POST', '/_admin/apps/enable', { id: 'ghost' })).status).toBe(404);
  });

  it('disable unknown app is 404', async () => {
    const { admin } = await world();
    expect((await admin('POST', '/_admin/apps/disable', { id: 'ghost' })).status).toBe(404);
  });

  it('release plan for unknown target is 404', async () => {
    const { dir, admin } = await world();
    await installApp(admin, dir, 'rp-app', '1.0.0');
    expect(
      (await admin('POST', '/_admin/releases/plan', { kind: 'rollback', to: 'rel_missing' }))
        .status,
    ).toBe(404);
  });

  it('apply with mismatched trusted digest is refused', async () => {
    const { dir, admin } = await world();
    const { manifest, schemas } = await buildAppManifest({
      id: 'trust-app',
      version: '1.0.0',
      schema: schema(),
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
    });
    const out = join(dir, 'trust');
    mkdirSync(out, { recursive: true });
    await writeFixtureArtifact({ outDir: out, manifest, schemas });
    const imp = await admin('POST', '/_admin/apps/import', { path: out });
    const plan = await admin('POST', '/_admin/apps/plan', {
      artifactDigest: imp.body.data.digest,
    });
    const bad = await admin('POST', '/_admin/apps/apply', {
      artifactDigest: imp.body.data.digest,
      planDigest: plan.body.data.plan!.digest,
      approval: {
        approvedGrants: (
          plan.body.data.plan!.grants as Array<{ resource: string; operations: string[] }>
        ).map((g) => ({
          resource: g.resource,
          operations: g.operations,
        })),
        approvedSchemas: plan.body.data
          .plan!.schemaDeployments.filter(
            (d: { needsApproval?: boolean; blocked?: boolean }) => d.needsApproval && !d.blocked,
          )
          .map((d: { schemaId: string; toVersion: string; databaseAlias: string }) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        trustedArtifactDigest: `sha256:${'0'.repeat(64)}`,
      },
    });
    expect(bad.status).toBe(409);
  });

  it('GET apps/info requires id', async () => {
    const { admin } = await world();
    expect((await admin('GET', '/_admin/apps/info')).status).toBe(422);
  });

  it('fixture artifacts verify with the real compiler verifier', async () => {
    const { verifyArtifact } = await import('@meitheal/compiler');
    const dir = mkdtempSync(join(tmpdir(), 'fix-'));
    temps.push(dir);
    const { manifest, schemas } = await buildAppManifest({
      id: 'verify-me',
      version: '1.0.0',
      schema: schema(),
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
    });
    const out = join(dir, 'art');
    mkdirSync(out, { recursive: true });
    await writeFixtureArtifact({ outDir: out, manifest, schemas });
    const v = await verifyArtifact(out);
    expect(v.ok).toBe(true);
    expect(v.digest).toMatch(/^sha256:/);
  });

  it('member cannot read /api/releases', async () => {
    const { runner, admin } = await world();
    const user = (await admin('POST', '/_admin/users', { displayName: 'Mem', role: 'member' })).body
      .data.user;
    const ex = await admin('POST', '/_admin/exchange', { as: user.id });
    const login = await httpCall(runner.port, 'POST', '/auth/exchange', {
      headers: { origin: runner.url },
      body: { code: ex.body.data.code },
    });
    const cookie = (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!;
    expect(
      (await httpCall(runner.port, 'GET', '/api/releases', { headers: { cookie } })).status,
    ).toBe(403);
  });
});
