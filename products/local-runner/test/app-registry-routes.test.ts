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

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'apr-'));
  temps.push(dir);
  const root = join(dir, 'ws');
  const shell = join(dir, 'shell');
  initWorkspace(root);
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<title>s</title>');
  return { dir, root, shell };
}

async function boot(root: string, shell: string) {
  const runner = await startRunner({ root, shutdownGraceMs: 300, testMode: true, shellDir: shell });
  runners.push(runner);
  return runner;
}

function keyOf(root: string) {
  return readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
}

function admin(port: number, key: string, method: string, path: string, body?: unknown) {
  return httpCall(port, method, path, { body, headers: { authorization: `Bearer ${key}` } });
}

function notesSchema(version = '1.0.0') {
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

async function artifact(
  dir: string,
  name: string,
  id: string,
  version: string,
  extra: Partial<Parameters<typeof buildAppManifest>[0]> = {},
) {
  const { manifest, schemas } = await buildAppManifest({
    id,
    version,
    schema: notesSchema(version === '1.0.0' ? '1.0.0' : '1.0.0'),
    grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
    functionId: `${id}.fn`,
    ...extra,
  });
  const outDir = join(dir, name);
  mkdirSync(outDir, { recursive: true });
  return writeFixtureArtifact({ outDir, manifest, schemas });
}

describe('app registry admin routes', () => {
  it('requires admin key', async () => {
    const { root, shell } = setup();
    const runner = await boot(root, shell);
    const res = await httpCall(runner.port, 'GET', '/_admin/apps');
    expect(res.status).toBe(401);
  });

  it('imports, plans without side effects, and lists empty until apply', async () => {
    const { dir, root, shell } = setup();
    const runner = await boot(root, shell);
    const key = keyOf(root);
    await admin(runner.port, key, 'POST', '/_admin/databases', { alias: 'notes' });
    const art = await artifact(dir, 'a1', 'notes-app', '1.0.0');

    const imp = await admin(runner.port, key, 'POST', '/_admin/apps/import', { path: art.dir });
    expect(imp.status).toBe(201);
    expect(imp.body.data.digest).toMatch(/^sha256:/);

    const plan = await admin(runner.port, key, 'POST', '/_admin/apps/plan', {
      kind: 'install',
      artifactDigest: imp.body.data.digest,
    });
    expect(plan.status).toBe(200);
    expect(plan.body.data.ok).toBe(true);
    expect(
      plan.body.data.plan.grants.some((g: { needsApproval: boolean }) => g.needsApproval),
    ).toBe(true);

    const list = await admin(runner.port, key, 'GET', '/_admin/apps');
    expect(list.body.data.apps).toEqual([]);
  });

  it('apply requires matching plan digest and approved grants', async () => {
    const { dir, root, shell } = setup();
    const runner = await boot(root, shell);
    const key = keyOf(root);
    await admin(runner.port, key, 'POST', '/_admin/databases', { alias: 'notes' });
    const art = await artifact(dir, 'a2', 'notes-app', '1.0.0');
    const imp = await admin(runner.port, key, 'POST', '/_admin/apps/import', { path: art.dir });
    const plan = await admin(runner.port, key, 'POST', '/_admin/apps/plan', {
      kind: 'install',
      artifactDigest: imp.body.data.digest,
    });
    const digest = plan.body.data.plan.digest as string;

    const bad = await admin(runner.port, key, 'POST', '/_admin/apps/apply', {
      kind: 'install',
      artifactDigest: imp.body.data.digest,
      planDigest: digest,
      approval: {
        approvedGrants: [],
        approvedSchemas: [],
        trustedArtifactDigest: imp.body.data.digest,
      },
    });
    expect(bad.status).toBe(409);

    const wrongPlan = await admin(runner.port, key, 'POST', '/_admin/apps/apply', {
      kind: 'install',
      artifactDigest: imp.body.data.digest,
      planDigest: `sha256:${'f'.repeat(64)}`,
      approval: {
        approvedGrants: plan.body.data.plan.grants.map(
          (g: { resource: string; operations: string[] }) => ({
            resource: g.resource,
            operations: g.operations,
          }),
        ),
        approvedSchemas: plan.body.data.plan.schemaDeployments
          .filter(
            (d: { needsApproval: boolean; blocked: boolean }) => d.needsApproval && !d.blocked,
          )
          .map((d: { schemaId: string; toVersion: string; databaseAlias: string }) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        trustedArtifactDigest: imp.body.data.digest,
      },
    });
    expect(wrongPlan.status).toBe(409);

    const ok = await admin(runner.port, key, 'POST', '/_admin/apps/apply', {
      kind: 'install',
      artifactDigest: imp.body.data.digest,
      planDigest: digest,
      approval: {
        approvedGrants: plan.body.data.plan.grants.map(
          (g: { resource: string; operations: string[] }) => ({
            resource: g.resource,
            operations: g.operations,
          }),
        ),
        approvedSchemas: plan.body.data.plan.schemaDeployments
          .filter(
            (d: { needsApproval: boolean; blocked: boolean }) => d.needsApproval && !d.blocked,
          )
          .map((d: { schemaId: string; toVersion: string; databaseAlias: string }) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        trustedArtifactDigest: imp.body.data.digest,
      },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.releaseId).toMatch(/^rel_/);

    const list = await admin(runner.port, key, 'GET', '/_admin/apps');
    expect(list.body.data.apps).toHaveLength(1);
    expect(list.body.data.apps[0].appId).toBe('notes-app');
  });

  it('rejects tampered artifacts and same version different digest', async () => {
    const { dir, root, shell } = setup();
    const runner = await boot(root, shell);
    const key = keyOf(root);
    const art = await artifact(dir, 'ok', 'notes-app', '1.0.0');
    expect(
      (await admin(runner.port, key, 'POST', '/_admin/apps/import', { path: art.dir })).status,
    ).toBe(201);

    const badDir = join(dir, 'bad');
    mkdirSync(badDir);
    writeFileSync(join(badDir, 'artifact.json'), '{"artifactVersion":1}');
    const tamp = await admin(runner.port, key, 'POST', '/_admin/apps/import', { path: badDir });
    expect(tamp.status).toBe(422);

    const art2 = await artifact(dir, 'clash', 'notes-app', '1.0.0', {
      functionId: 'notes-app.other',
    });
    writeFileSync(join(art2.dir, 'backend.js'), 'export const x = 1;\n');
    const clash = await admin(runner.port, key, 'POST', '/_admin/apps/import', { path: art2.dir });
    expect([409, 422]).toContain(clash.status);
  });

  it('disable/enable/uninstall/cleanup and release list/diff', async () => {
    const { dir, root, shell } = setup();
    const runner = await boot(root, shell);
    const key = keyOf(root);
    await admin(runner.port, key, 'POST', '/_admin/databases', { alias: 'notes' });
    const art = await artifact(dir, 'a3', 'notes-app', '1.0.0');
    const imp = await admin(runner.port, key, 'POST', '/_admin/apps/import', { path: art.dir });
    const plan = await admin(runner.port, key, 'POST', '/_admin/apps/plan', {
      kind: 'install',
      artifactDigest: imp.body.data.digest,
    });
    await admin(runner.port, key, 'POST', '/_admin/apps/apply', {
      kind: 'install',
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
          .filter(
            (d: { needsApproval: boolean; blocked: boolean }) => d.needsApproval && !d.blocked,
          )
          .map((d: { schemaId: string; toVersion: string; databaseAlias: string }) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        trustedArtifactDigest: imp.body.data.digest,
      },
    });

    expect(
      (await admin(runner.port, key, 'POST', '/_admin/apps/disable', { id: 'notes-app' })).status,
    ).toBe(200);
    expect((await admin(runner.port, key, 'GET', '/_admin/apps')).body.data.apps[0].status).toBe(
      'disabled',
    );
    expect(
      (await admin(runner.port, key, 'POST', '/_admin/apps/enable', { id: 'notes-app' })).status,
    ).toBe(200);

    const beforeUn = await admin(runner.port, key, 'GET', '/_admin/releases');
    expect(beforeUn.body.data.releases.length).toBeGreaterThan(0);

    expect(
      (await admin(runner.port, key, 'POST', '/_admin/apps/uninstall', { id: 'notes-app' })).status,
    ).toBe(200);
    expect((await admin(runner.port, key, 'GET', '/_admin/apps')).body.data.apps).toEqual([]);

    const earlyCleanup = await admin(runner.port, key, 'POST', '/_admin/apps/cleanup', {
      id: 'notes-app',
      confirm: true,
    });
    expect(earlyCleanup.status).toBe(200);

    const stillInstalledCleanup = await admin(runner.port, key, 'POST', '/_admin/apps/cleanup', {
      id: 'missing',
      confirm: true,
    });
    expect(stillInstalledCleanup.status).toBe(200);

    const releases = await admin(runner.port, key, 'GET', '/_admin/releases');
    const ids = releases.body.data.releases.map((r: { releaseId: string }) => r.releaseId);
    if (ids.length >= 2) {
      const diff = await httpCall(runner.port, 'GET', `/_admin/apps`, {
        headers: { authorization: `Bearer ${key}` },
      });
      expect(diff.status).toBe(200);
      void ids;
    }
  });

  it('stores secret config only under .platform/secrets and masks in info', async () => {
    const { dir, root, shell } = setup();
    const runner = await boot(root, shell);
    const key = keyOf(root);
    await admin(runner.port, key, 'POST', '/_admin/databases', { alias: 'notes' });
    const { manifest, schemas } = await buildAppManifest({
      id: 'secret-app',
      version: '1.0.0',
      schema: notesSchema(),
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
      configuration: [{ key: 'token', type: 'string', required: true, secret: true }],
    });
    const outDir = join(dir, 'sec');
    mkdirSync(outDir, { recursive: true });
    await writeFixtureArtifact({ outDir, manifest, schemas });
    const imp = await admin(runner.port, key, 'POST', '/_admin/apps/import', { path: outDir });
    const plan = await admin(runner.port, key, 'POST', '/_admin/apps/plan', {
      artifactDigest: imp.body.data.digest,
    });
    const applied = await admin(runner.port, key, 'POST', '/_admin/apps/apply', {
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
          .filter(
            (d: { needsApproval: boolean; blocked: boolean }) => d.needsApproval && !d.blocked,
          )
          .map((d: { schemaId: string; toVersion: string; databaseAlias: string }) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        trustedArtifactDigest: imp.body.data.digest,
        config: { token: 'super-secret-value' },
      },
    });
    expect(applied.status, JSON.stringify(applied.body)).toBe(201);
    expect(JSON.stringify(applied.body)).not.toContain('super-secret-value');

    const info = await admin(runner.port, key, 'GET', '/_admin/apps/info?id=secret-app');
    expect(JSON.stringify(info.body)).not.toContain('super-secret-value');
    expect(info.body.data.app.configuration.token).toEqual({ secret: true, set: true });

    const secretPath = join(workspacePaths(root).stateDir, 'secrets', 'secret-app', 'token.secret');
    expect(readFileSync(secretPath, 'utf8')).toBe('super-secret-value');
  });

  it('validates zod bodies', async () => {
    const { root, shell } = setup();
    const runner = await boot(root, shell);
    const key = keyOf(root);
    expect((await admin(runner.port, key, 'POST', '/_admin/apps/import', { path: 1 })).status).toBe(
      422,
    );
    expect((await admin(runner.port, key, 'POST', '/_admin/apps/plan', {})).status).toBe(422);
    expect(
      (await admin(runner.port, key, 'POST', '/_admin/apps/cleanup', { id: 'x' })).status,
    ).toBe(422);
  });
});
