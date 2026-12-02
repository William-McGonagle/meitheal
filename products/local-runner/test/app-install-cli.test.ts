import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { initWorkspace } from '@meitheal/adapter-local';
import { commands, runCli, startRunner, type RunningRunner } from '../src/index.js';
import { buildAppManifest, writeFixtureArtifact } from './artifact-fixture.js';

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

function capture(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (t: string) => out.push(t),
      stderr: (t: string) => err.push(t),
      cwd: () => cwd,
      env: {},
    },
    out,
    err,
    text: () => out.join(''),
    parse: () =>
      JSON.parse(out.join('')) as { ok: boolean; data?: unknown; error?: { code: string } },
  };
}

async function cli(root: string, args: string[]) {
  const c = capture(root);
  const code = await runCli([...args, '--workspace', root, '--json'], commands, c.io);
  return { code, ...c };
}

function schema() {
  return canonicalizeSchema(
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
}

describe('app install CLI', () => {
  it('prints usage for missing args (exit 2)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-'));
    temps.push(dir);
    const root = join(dir, 'ws');
    initWorkspace(root);
    const r = await cli(root, ['app', 'install']);
    expect(r.code).toBe(2);
  });

  it('requires runner for list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-'));
    temps.push(dir);
    const root = join(dir, 'ws');
    initWorkspace(root);
    const r = await cli(root, ['app', 'list']);
    expect(r.code).toBe(1);
  });

  it('install --plan then install with --yes-grants; refuses silent grant approval', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-'));
    temps.push(dir);
    const root = join(dir, 'ws');
    const shell = join(dir, 'shell');
    initWorkspace(root);
    mkdirSync(shell);
    writeFileSync(join(shell, 'index.html'), '<t/>');
    const runner = await startRunner({
      root,
      shutdownGraceMs: 300,
      testMode: true,
      shellDir: shell,
    });
    runners.push(runner);

    await cli(root, ['database', 'create', 'notes']);
    const { manifest, schemas } = await buildAppManifest({
      id: 'cli-app',
      version: '1.0.0',
      schema: schema(),
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read', 'create'] }],
    });
    const art = join(dir, 'art');
    mkdirSync(art);
    await writeFixtureArtifact({ outDir: art, manifest, schemas });

    const plan = await cli(root, ['app', 'install', art, '--plan']);
    expect(plan.code, plan.err.join('') + plan.text()).toBe(0);
    expect(plan.parse().data).toMatchObject({ plan: { appId: 'cli-app' } });

    const silent = await cli(root, ['app', 'install', art]);
    expect(silent.code).toBe(2);

    const yes = await cli(root, [
      'app',
      'install',
      art,
      '--approve-all-proposed-schemas',
      '--yes-grants',
      'db/notes/table/tbl_note:read+create',
    ]);
    expect(yes.code, yes.err.join('') + yes.text()).toBe(0);

    const list = await cli(root, ['app', 'list']);
    const listData = list.parse().data as { apps: Array<{ appId: string }> };
    expect(listData.apps[0]!.appId).toBe('cli-app');

    const info = await cli(root, ['app', 'info', 'cli-app']);
    expect(info.code).toBe(0);

    const releases = await cli(root, ['release', 'list']);
    expect(releases.code).toBe(0);
    const relData = releases.parse().data as { releases: unknown[] };
    expect(relData.releases.length).toBeGreaterThan(0);

    expect((await cli(root, ['app', 'disable', 'cli-app'])).code).toBe(0);
    expect((await cli(root, ['app', 'enable', 'cli-app'])).code).toBe(0);
    expect((await cli(root, ['app', 'uninstall', 'cli-app'])).code).toBe(0);
    expect((await cli(root, ['app', 'cleanup', 'cli-app'])).code).toBe(2); // needs --confirm
    expect((await cli(root, ['app', 'cleanup', 'cli-app', '--confirm'])).code).toBe(0);
  });

  it('release plan/apply/rollback usage requires --to', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-'));
    temps.push(dir);
    const root = join(dir, 'ws');
    initWorkspace(root);
    expect((await cli(root, ['release', 'plan'])).code).toBe(2);
    expect((await cli(root, ['release', 'apply'])).code).toBe(2);
    expect((await cli(root, ['release', 'rollback'])).code).toBe(2);
  });

  it('app info usage requires appId', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-'));
    temps.push(dir);
    const root = join(dir, 'ws');
    initWorkspace(root);
    expect((await cli(root, ['app', 'info'])).code).toBe(2);
    expect((await cli(root, ['app', 'disable'])).code).toBe(2);
    expect((await cli(root, ['app', 'uninstall'])).code).toBe(2);
  });
});
