/**
 * Phase 14 gate: CLI surface, link ≠ install, hot reload / broken-build recovery,
 * export/import round-trip, corrupt/missing artifact, data modes, backup/restore,
 * offline catalog, cross-workspace isolation.
 */
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  appendFileSync,
  cpSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import type { Digest } from '@meitheal/contracts';
import type { AppManifest } from '@meitheal/manifest';
import {
  BusinessDatabaseManager,
  bootstrapOwner,
  createAppRegistry,
  createLogicalDatabase,
  createPersona,
  deploySchema,
  getLogicalDatabase,
  issueExchangeCode,
  listSchemaVersions,
  logicalDatabasePath,
  openControlDb,
  openDatabase,
  publishSchemaVersion,
  seedBuiltinGrants,
} from '@meitheal/adapter-sqlite';
import { canonicalizeSchema, check, defineSchema, table, t } from '@meitheal/schema';
import { commands } from '../src/cli/commands.js';
import { runCli, type CliIo } from '../src/cli/cli.js';
import {
  TOKEN_TABLES,
  assertSafeBundleRelPath,
  backupWorkspaceWithInstructions,
  exportWorkspaceBundle,
  importWorkspaceBundle,
} from '../src/workspace/workspace-bundle.js';
import { linkApp, listLinkedApps, unlinkApp } from '../src/apps/linked-apps.js';
import {
  previewOverlayChanges,
  readReloadEpoch,
  resolveLastGoodOverlay,
  startDevOverlay,
} from '../src/workspace/dev-overlay.js';
import { scaffoldApp, resolveSdkSource } from '../src/apps/app-scaffold.js';
import { exportAuthorizedCatalog } from '../src/catalog/catalog-export.js';
import { seedDatabaseFromFixture } from '../src/data/database-seed.js';
import { TMP_ROOT, ensureTmpRoot, prepareScaffoldLinks } from './app-helpers.js';

const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) {
    const d = temps.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

function capture(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    cwd: () => cwd,
    env: {},
  };
  return { io, out, err, joined: () => out.join(''), json: () => JSON.parse(out.join('')) };
}

async function cli(root: string, args: string[]) {
  const c = capture(root);
  const code = await runCli([...args, '--workspace', root, '--json'], commands, c.io);
  return { code, ...c, body: c.out.length ? c.json() : null };
}

describe('phase14 CLI surface (14.01)', () => {
  it('registers target command groups with --help and structured errors', async () => {
    const root = join(tempDir('p14-cli-'), 'ws');
    initWorkspace(root);
    const help = capture(root);
    expect(await runCli(['help'], commands, help.io)).toBe(0);
    const text = help.joined();
    for (const needle of [
      'app link',
      'app unlink',
      'app build',
      'app install',
      'workspace export',
      'workspace import',
      'workspace backup',
      'workspace restore',
      'database seed',
      'catalog export',
      'types',
      'logs',
      'doctor',
      'dev',
    ]) {
      expect(text, needle).toContain(needle);
    }

    const bad = capture(root);
    expect(await runCli(['workspace', 'export', '--json'], commands, bad.io)).toBe(2);
    expect(bad.json().error.code).toBe('INVALID_REQUEST');
  });
});

describe('phase14 app link ≠ install (14.03)', () => {
  it('links with --trust, lists, unlinks; refuses without trust', async () => {
    const dir = tempDir('p14-link-');
    const root = join(dir, 'ws');
    initWorkspace(root);
    const appDir = join(dir, 'apps', 'notes');
    scaffoldApp({
      appId: 'customer-notes',
      directory: appDir,
      name: 'Notes',
      sdkSource: resolveSdkSource('packs', dir),
    });

    const noTrust = await cli(root, ['app', 'link', appDir]);
    expect(noTrust.code).toBe(2);

    const linked = await cli(root, ['app', 'link', appDir, '--trust']);
    expect(linked.code, linked.err.join('') + linked.joined()).toBe(0);
    expect(linked.body.data.immutableInstallEquivalent).toBe(false);
    expect(linked.body.data.trusted).toBe(true);
    expect(linked.err.join('')).toMatch(/subsequent code edits/i);

    const list = await cli(root, ['app', 'links']);
    expect(list.code).toBe(0);
    expect(list.body.data.apps).toHaveLength(1);

    const paths = workspacePaths(root);
    expect(listLinkedApps(paths)[0]?.appId).toBe('customer-notes');
    unlinkApp(paths, 'customer-notes');
    expect(listLinkedApps(paths)).toHaveLength(0);
  });
});

describe('phase14 export/import + data modes (14.05–14.07)', () => {
  it('round-trips data=none; dry-run; refuses overwrite; corrupt and missing files fail', async () => {
    const dir = tempDir('p14-bundle-');
    const root = join(dir, 'ws');
    initWorkspace(root, { name: 'acme' });

    const bundle = join(dir, 'acme.bundle');
    const exported = await exportWorkspaceBundle({
      workspaceRoot: root,
      destDir: bundle,
      dataMode: 'none',
    });
    expect(exported.manifest.kind).toBe('platform.workspace-bundle');
    expect(exported.manifest.dataMode).toBe('none');
    expect(exported.manifest.dataDisclaimer).toMatch(/Schema\/catalog only/);
    expect(existsSync(join(bundle, 'manifest.json'))).toBe(true);

    const dry = await importWorkspaceBundle({
      bundleDir: bundle,
      directory: join(dir, 'copy'),
      dryRun: true,
    });
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.workspaceDir).toBeNull();
    expect(existsSync(join(dir, 'copy'))).toBe(false);

    const imported = await importWorkspaceBundle({
      bundleDir: bundle,
      directory: join(dir, 'copy'),
    });
    expect(imported.ok, JSON.stringify(imported.issues)).toBe(true);
    expect(imported.workspaceId).toMatch(/^ws_/);
    expect(existsSync(join(dir, 'copy', 'platform.workspace.json'))).toBe(true);

    const overwrite = await importWorkspaceBundle({
      bundleDir: bundle,
      directory: join(dir, 'copy'),
    });
    expect(overwrite.ok).toBe(false);
    expect(overwrite.issues.some((i) => i.code === 'TARGET_NOT_EMPTY')).toBe(true);

    // Corrupt checksum
    const corruptDir = join(dir, 'corrupt.bundle');
    cpSync(bundle, corruptDir, { recursive: true });
    const manif = JSON.parse(readFileSync(join(corruptDir, 'manifest.json'), 'utf8')) as {
      checksums: Array<{ path: string; sha256: string; size: number }>;
    };
    expect(manif.checksums.length).toBeGreaterThan(0);
    const victim = manif.checksums[0]!.path;
    writeFileSync(join(corruptDir, victim), 'tampered\n');
    const bad = await importWorkspaceBundle({
      bundleDir: corruptDir,
      directory: join(dir, 'bad-out'),
    });
    expect(bad.ok).toBe(false);
    expect(bad.issues.some((i) => i.code === 'CHECKSUM_MISMATCH' && i.path === victim)).toBe(true);
    expect(existsSync(join(dir, 'bad-out'))).toBe(false);

    const traversal = join(dir, 'traversal.bundle');
    cpSync(bundle, traversal, { recursive: true });
    const m3 = JSON.parse(readFileSync(join(traversal, 'manifest.json'), 'utf8')) as {
      checksums: Array<{ path: string; sha256: string; size: number }>;
    };
    m3.checksums.push({ path: '../../etc/passwd', sha256: 'sha256:' + 'b'.repeat(64), size: 1 });
    writeFileSync(join(traversal, 'manifest.json'), JSON.stringify(m3, null, 2));
    const trav = await importWorkspaceBundle({
      bundleDir: traversal,
      directory: join(dir, 'trav-out'),
    });
    expect(trav.ok).toBe(false);
    expect(trav.issues.some((i) => i.code === 'UNSAFE_PATH')).toBe(true);
    expect(existsSync(join(dir, 'trav-out'))).toBe(false);

    // A listed entry that is a symlink to a file outside the bundle is rejected, even with a matching hash.
    const linked = join(dir, 'symlink.bundle');
    cpSync(bundle, linked, { recursive: true });
    const outside = join(dir, 'outside.txt');
    writeFileSync(outside, 'outside\n');
    symlinkSync(outside, join(linked, 'leak.txt'));
    const m4 = JSON.parse(readFileSync(join(linked, 'manifest.json'), 'utf8')) as {
      checksums: Array<{ path: string; sha256: string; size: number }>;
    };
    m4.checksums.push({
      path: 'leak.txt',
      sha256: `sha256:${createHash('sha256').update('outside\n').digest('hex')}`,
      size: 8,
    });
    writeFileSync(join(linked, 'manifest.json'), JSON.stringify(m4, null, 2));
    const leak = await importWorkspaceBundle({
      bundleDir: linked,
      directory: join(dir, 'leak-out'),
    });
    expect(leak.ok).toBe(false);
    expect(leak.issues.some((i) => i.code === 'UNSAFE_PATH' && i.path === 'leak.txt')).toBe(true);
    expect(existsSync(join(dir, 'leak-out'))).toBe(false);

    // Missing artifact listed in checksums
    const missingDir = join(dir, 'missing.bundle');
    cpSync(bundle, missingDir, { recursive: true });
    const m2 = JSON.parse(readFileSync(join(missingDir, 'manifest.json'), 'utf8')) as {
      checksums: Array<{ path: string; sha256: string; size: number }>;
      includeArtifacts: boolean;
    };
    m2.checksums.push({
      path: 'artifacts/ghost/artifact.json',
      sha256: 'sha256:' + 'a'.repeat(64),
      size: 1,
    });
    m2.includeArtifacts = true;
    writeFileSync(join(missingDir, 'manifest.json'), JSON.stringify(m2, null, 2));
    const miss = await importWorkspaceBundle({
      bundleDir: missingDir,
      directory: join(dir, 'miss-out'),
      dryRun: true,
    });
    expect(miss.ok).toBe(false);
    expect(miss.issues.some((i) => i.code === 'MISSING_FILE')).toBe(true);

    expect(() => assertSafeBundleRelPath('../escape')).toThrow();
    expect(() => assertSafeBundleRelPath('/abs')).toThrow();
  });

  it('mock mode never claims anonymization; sample truncates with notes', async () => {
    const dir = tempDir('p14-data-');
    const root = join(dir, 'ws');
    initWorkspace(root);
    // Create empty logical DB via control so mock export has something to talk about — none is fine
    const bundle = join(dir, 'mock.bundle');
    const result = await exportWorkspaceBundle({
      workspaceRoot: root,
      destDir: bundle,
      dataMode: 'mock',
    });
    expect(result.manifest.dataMode).toBe('mock');
    expect(result.manifest.dataDisclaimer).toMatch(/not anonymized/i);
    expect(result.manifest.dataDisclaimer).not.toMatch(/anonymiz(?:ed|ation) complete/i);
  });
});

describe('phase14 backup/restore + types/catalog (14.04, 14.09)', () => {
  it('backup writes RECOVERY.md; types/catalog export fingerprint; restore needs --confirm', async () => {
    const dir = tempDir('p14-bak-');
    const root = join(dir, 'ws');
    initWorkspace(root);
    const bak = await backupWorkspaceWithInstructions({
      workspaceRoot: root,
      destDir: join(dir, 'backup'),
    });
    expect(existsSync(bak.recoveryInstructionsPath)).toBe(true);
    expect(readFileSync(bak.recoveryInstructionsPath, 'utf8')).toContain(
      'platform workspace restore',
    );

    const types = await cli(root, ['types', '--out', join(dir, 'gen')]);
    expect(types.code, types.joined()).toBe(0);
    expect(types.body.data.fingerprint).toMatch(/^sha256:/);
    expect(existsSync(join(dir, 'gen', 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(dir, 'gen', 'catalog.json'))).toBe(true);

    const catalog = await cli(root, ['catalog', 'export', '--out', join(dir, 'cat')]);
    expect(catalog.code).toBe(0);

    const noConfirm = await cli(root, [
      'workspace',
      'restore',
      bak.destination,
      '--directory',
      join(dir, 'restored'),
    ]);
    expect(noConfirm.code).toBe(2);

    const restored = await cli(root, [
      'workspace',
      'restore',
      bak.destination,
      '--directory',
      join(dir, 'restored'),
      '--confirm',
    ]);
    expect(restored.code, restored.joined() + restored.err.join('')).toBe(0);
    expect(existsSync(join(dir, 'restored', 'platform.workspace.json'))).toBe(true);
  });
});

describe('phase14 hot reload + broken build recovery (14.02, 14.10)', () => {
  it('fresh external scaffold builds, bumps the reload epoch, and keeps last-good when broken', async () => {
    ensureTmpRoot();
    const dir = mkdtempSync(join(TMP_ROOT, 'p14-dev-'));
    temps.push(dir);
    const root = join(dir, 'ws');
    initWorkspace(root);
    const appDir = join(dir, 'apps', 'notes');
    scaffoldApp({
      appId: 'dev-notes',
      directory: appDir,
      name: 'Dev Notes',
      sdkSource: { kind: 'packs', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    prepareScaffoldLinks(appDir);
    const types = capture(appDir);
    expect(
      await runCli(['app', 'types', '--trust', '--json'], commands, types.io),
      types.joined() + types.err.join(''),
    ).toBe(0);

    const paths = workspacePaths(root);
    linkApp({ paths, sourceDir: appDir, trust: true, appId: 'dev-notes' });
    const reloads: Array<{ epoch: number; appId: string }> = [];
    const overlay = startDevOverlay({
      paths,
      watch: false,
      debounceMs: 50,
      logger: { log: () => undefined },
      onReload: (epoch, appId) => reloads.push({ epoch, appId }),
    });
    try {
      await overlay.rebuild('dev-notes');
      const ready = overlay.status().apps.find((a) => a.appId === 'dev-notes')!;
      expect(
        ready.status,
        JSON.stringify({
          diagnostics: ready.diagnostics,
          lastError: ready.lastError,
          sourceDir: ready.sourceDir,
        }),
      ).toBe('ready');
      expect(ready.overlayDigest).toMatch(/^sha256:/);
      expect(ready.preview).toMatchObject({
        installedVersion: null,
        requiresApproval: true,
        applied: false,
      });
      const control = openControlDb(paths.controlDb).db;
      try {
        expect(createAppRegistry(control).getActiveRelease()).toBeUndefined();
      } finally {
        control.close();
      }
      expect(reloads).toEqual([{ epoch: 1, appId: 'dev-notes' }]);
      expect(readReloadEpoch(paths)).toBe(1);
      const lastGood = resolveLastGoodOverlay(paths, 'dev-notes');
      expect(lastGood).toBeDefined();
      const overlayJson = join(paths.stateDir, 'dev-overlay', 'dev-notes', 'overlay.json');
      const goodDigest = (JSON.parse(readFileSync(overlayJson, 'utf8')) as { digest: string })
        .digest;

      const appTs = join(appDir, 'app.ts');
      const original = readFileSync(appTs, 'utf8');
      writeFileSync(appTs, `${original}\nconst broken: number = 'not a number';\n`);
      await overlay.rebuild('dev-notes');
      const broken = overlay.status().apps.find((a) => a.appId === 'dev-notes')!;
      expect(broken.status).toBe('broken');
      expect(broken.diagnostics.length).toBeGreaterThan(0);
      expect(resolveLastGoodOverlay(paths, 'dev-notes')).toBe(lastGood);
      expect((JSON.parse(readFileSync(overlayJson, 'utf8')) as { digest: string }).digest).toBe(
        goodDigest,
      );
      expect(readReloadEpoch(paths)).toBe(1);

      writeFileSync(appTs, original);
      await overlay.rebuild('dev-notes');
      expect(overlay.status().apps.find((a) => a.appId === 'dev-notes')!.status).toBe('ready');
    } finally {
      overlay.stop();
    }
  }, 180_000);
});

describe('phase14 file watching (14.02)', () => {
  it('debounced fs.watch rebuilds on edit: broken on bad source, ready again on fix', async () => {
    ensureTmpRoot();
    const dir = mkdtempSync(join(TMP_ROOT, 'p14-watch-'));
    temps.push(dir);
    const root = join(dir, 'ws');
    initWorkspace(root);
    const appDir = join(dir, 'apps', 'notes');
    scaffoldApp({
      appId: 'watch-notes',
      directory: appDir,
      name: 'Watch Notes',
      sdkSource: { kind: 'packs', recordedAt: '1970-01-01T00:00:00.000Z' },
    });
    prepareScaffoldLinks(appDir);
    const types = capture(appDir);
    expect(await runCli(['app', 'types', '--trust', '--json'], commands, types.io)).toBe(0);
    const paths = workspacePaths(root);
    linkApp({ paths, sourceDir: appDir, trust: true, appId: 'watch-notes' });

    const overlay = startDevOverlay({
      paths,
      debounceMs: 100,
      logger: { log: () => undefined },
    });
    const statusOf = () => overlay.status().apps.find((a) => a.appId === 'watch-notes')!.status;
    const waitFor = async (want: string) => {
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline) {
        if (statusOf() === want) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`timed out waiting for ${want}; last=${statusOf()}`);
    };
    try {
      await waitFor('ready');
      const appTs = join(appDir, 'app.ts');
      const original = readFileSync(appTs, 'utf8');
      writeFileSync(appTs, `${original}\nconst broken: number = 'nope';\n`);
      await waitFor('broken');
      writeFileSync(appTs, original);
      await waitFor('ready');
    } finally {
      overlay.stop();
    }
  }, 60_000);
});

async function crmWorkspace(
  root: string,
): Promise<{ table: string; idCol: string; nameCol: string }> {
  initWorkspace(root, { name: 'crm' });
  const paths = workspacePaths(root);
  const { db } = openControlDb(paths.controlDb);
  const manager = new BusinessDatabaseManager({ controlDb: db, databasesDir: paths.databasesDir });
  try {
    seedBuiltinGrants(db);
    const { user } = bootstrapOwner(db, { displayName: 'Owner' });
    issueExchangeCode(db, { userId: user.id });
    createLogicalDatabase(db, { alias: 'crm', databasesDir: paths.databasesDir });
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'crm.customers',
        version: '1.0.0',
        tables: {
          customers: table('customers', {
            id: 'tbl_customer',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }).unique(),
              name: t.text({ id: 'fld_name' }),
            },
          }),
        },
      }),
    );
    await publishSchemaVersion(db, ir, { createdBy: 'test' });
    await deploySchema(manager, db, {
      databaseAlias: 'crm',
      schemaId: 'crm.customers',
      version: '1.0.0',
    });
  } finally {
    await manager.closeAll();
    db.close();
  }
  const file = businessFile(root, 'crm');
  const bdb = openDatabase(file, { readOnly: true, wal: false });
  try {
    const tables = (
      bdb
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'`,
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    const tableName = tables.find((n) => /customer/i.test(n))!;
    const cols = (
      bdb.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    return {
      table: tableName,
      idCol: cols.find((c) => /(^|_)id$/i.test(c))!,
      nameCol: cols.find((c) => /name/i.test(c))!,
    };
  } finally {
    bdb.close();
  }
}

function businessFile(root: string, alias: string): string {
  const paths = workspacePaths(root);
  const { db } = openControlDb(paths.controlDb);
  try {
    return logicalDatabasePath(paths.databasesDir, getLogicalDatabase(db, alias)!);
  } finally {
    db.close();
  }
}

async function seed(root: string, fixture: unknown) {
  const paths = workspacePaths(root);
  const file = join(paths.stateDir, `fixture-${Date.now()}-${Math.random()}.json`);
  writeFileSync(file, JSON.stringify(fixture));
  const { db } = openControlDb(paths.controlDb);
  try {
    return await seedDatabaseFromFixture({ controlDb: db, paths, alias: 'crm', fixturePath: file });
  } finally {
    db.close();
  }
}

describe('phase14 data round-trip, seed, sample/mock, persona catalog (14.04, 14.06, 14.07, 14.09)', () => {
  it('seed never overwrites; snapshot round-trip keeps rows and IDs but strips token hashes', async () => {
    const dir = tempDir('p14-snap-');
    const root = join(dir, 'ws');
    const { table: tbl, idCol, nameCol } = await crmWorkspace(root);
    const ada = '00000000-0000-4000-8000-000000000001';
    const bob = '00000000-0000-4000-8000-000000000002';

    const first = await seed(root, {
      tables: {
        [tbl]: [
          { [idCol]: ada, [nameCol]: 'Ada' },
          { [idCol]: bob, [nameCol]: 'Bob' },
        ],
      },
    });
    expect(first.tables[0]).toMatchObject({ inserted: 2, conflicts: [] });
    const again = await seed(root, { tables: { [tbl]: [{ [idCol]: ada, [nameCol]: 'Mallory' }] } });
    expect(again.tables[0]).toMatchObject({ inserted: 0, conflicts: [ada] });
    await expect(
      seed(root, { anonymizationClaim: true, tables: { [tbl]: [] } }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const sample = await exportWorkspaceBundle({
      workspaceRoot: root,
      destDir: join(dir, 'sample.bundle'),
      dataMode: 'sample',
      sampleLimit: 1,
    });
    const sampleData = JSON.parse(
      readFileSync(join(dir, 'sample.bundle', 'data', 'crm.json'), 'utf8'),
    ) as {
      anonymizationClaim: boolean;
      tables: Record<string, unknown[]>;
    };
    expect(sampleData.anonymizationClaim).toBe(false);
    expect(sampleData.tables[tbl]).toHaveLength(1);
    expect(Object.keys(sampleData.tables).every((n) => !n.startsWith('_'))).toBe(true);
    expect(sample.manifest.notes.some((n) => /truncated crm\./.test(n))).toBe(true);

    await exportWorkspaceBundle({
      workspaceRoot: root,
      destDir: join(dir, 'mock.bundle'),
      dataMode: 'mock',
    });
    const mockText = readFileSync(join(dir, 'mock.bundle', 'data', 'crm.json'), 'utf8');
    expect(mockText).not.toContain('Ada');

    const snap = await exportWorkspaceBundle({
      workspaceRoot: root,
      destDir: join(dir, 'snap.bundle'),
      dataMode: 'snapshot',
    });
    const snapControl = openDatabase(join(dir, 'snap.bundle', 'snapshot', 'control.sqlite'), {
      readOnly: true,
      wal: false,
    });
    try {
      for (const tokenTable of TOKEN_TABLES) {
        const row = snapControl.prepare(`SELECT count(*) AS n FROM "${tokenTable}"`).get() as {
          n: number;
        };
        expect(Number(row.n), tokenTable).toBe(0);
      }
    } finally {
      snapControl.close();
    }

    const imported = await importWorkspaceBundle({
      bundleDir: join(dir, 'snap.bundle'),
      directory: join(dir, 'restored'),
    });
    expect(imported.ok, JSON.stringify(imported.issues)).toBe(true);
    expect(imported.workspaceId).toBe(snap.manifest.sourceWorkspaceId);
    const rdb = openDatabase(businessFile(join(dir, 'restored'), 'crm'), {
      readOnly: true,
      wal: false,
    });
    try {
      const rows = rdb
        .prepare(`SELECT "${idCol}" AS id, "${nameCol}" AS name FROM "${tbl}" ORDER BY 2`)
        .all();
      expect(rows).toEqual([
        { id: ada, name: 'Ada' },
        { id: bob, name: 'Bob' },
      ]);
    } finally {
      rdb.close();
    }
  }, 60_000);

  it('data=none import publishes schemas and recreates databases under a new workspace ID', async () => {
    const dir = tempDir('p14-none-');
    const root = join(dir, 'ws');
    await crmWorkspace(root);
    const exported = await exportWorkspaceBundle({
      workspaceRoot: root,
      destDir: join(dir, 'none.bundle'),
      dataMode: 'none',
    });
    const imported = await importWorkspaceBundle({
      bundleDir: join(dir, 'none.bundle'),
      directory: join(dir, 'copy'),
    });
    expect(imported.ok, JSON.stringify(imported.issues)).toBe(true);
    expect(imported.workspaceId).not.toBe(exported.manifest.sourceWorkspaceId);
    const { db } = openControlDb(workspacePaths(join(dir, 'copy')).controlDb);
    try {
      expect(listSchemaVersions(db, 'crm.customers').map((v) => v.version)).toEqual(['1.0.0']);
      expect(getLogicalDatabase(db, 'crm')?.status).toBe('active');
      expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }

    // Invalid schema IR in a bundle (checksums recomputed) is rejected before anything is written.
    const tampered = join(dir, 'tampered.bundle');
    cpSync(join(dir, 'none.bundle'), tampered, { recursive: true });
    const schemaRel = 'schemas/crm.customers@1.0.0.json';
    writeFileSync(
      join(tampered, schemaRel),
      '{"id":"crm.customers","version":"1.0.0","tables":[]}',
    );
    const mf = JSON.parse(readFileSync(join(tampered, 'manifest.json'), 'utf8')) as {
      checksums: Array<{ path: string; sha256: string; size: number }>;
    };
    const entry = mf.checksums.find((c) => c.path === schemaRel)!;
    const body = readFileSync(join(tampered, schemaRel));
    entry.sha256 = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    entry.size = body.length;
    writeFileSync(join(tampered, 'manifest.json'), JSON.stringify(mf, null, 2));
    const rejected = await importWorkspaceBundle({
      bundleDir: tampered,
      directory: join(dir, 'never'),
      dryRun: true,
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.issues.some((i) => i.code === 'INVALID_SCHEMA')).toBe(true);
  }, 60_000);

  it('incompatible change preview: breaking schema + new grants are reported, never applied', async () => {
    const dir = tempDir('p14-preview-');
    const root = join(dir, 'ws');
    await crmWorkspace(root);
    const paths = workspacePaths(root);
    const approvedGrant = { resource: 'db/crm/tbl_customer', operations: ['read' as const] };
    const { db } = openControlDb(paths.controlDb);
    let releaseId: string;
    try {
      const reg = createAppRegistry(db);
      releaseId = 'rel_p14preview';
      const digest = `sha256:${'c'.repeat(64)}` as Digest;
      reg.saveRelease({
        releaseVersion: 1,
        releaseId,
        environment: 'env_local',
        parentReleaseId: null,
        planDigest: null,
        digest,
        createdAt: new Date().toISOString(),
        apps: [
          {
            appId: 'crm-app',
            version: '1.0.0',
            artifactDigest: digest,
            manifestDigest: digest,
            resolvedDependencies: [],
            grantsApproved: [approvedGrant],
            configDigest: null,
            schemaDeployments: [
              {
                schemaId: 'crm.customers',
                version: '1.0.0',
                digest,
                databaseAlias: 'crm',
                databaseId: getLogicalDatabase(db, 'crm')!.id,
              },
            ],
            status: 'active',
          },
        ],
      });
      const journal = reg.beginActivation({ releaseId, fromReleaseId: null, planDigest: null });
      reg.transitionJournal(journal.id, 'migrating');
      reg.transitionJournal(journal.id, 'verified');
      reg.activateRelease(releaseId, { expectedActiveReleaseId: null });
    } finally {
      db.close();
    }

    const breaking = canonicalizeSchema(
      defineSchema({
        id: 'crm.customers',
        version: '2.0.0',
        tables: {
          customers: table('customers', {
            id: 'tbl_customer',
            primaryKey: ['fld_id'],
            fields: { id: t.uuid({ id: 'fld_id' }).unique() },
          }),
        },
      }),
    );
    const newGrant = { resource: 'db/crm/tbl_customer', operations: ['update' as const] };
    const preview = previewOverlayChanges(
      paths,
      {
        id: 'crm-app',
        version: '2.0.0',
        grants: [approvedGrant, newGrant],
      } as unknown as AppManifest,
      [breaking],
    );
    expect(preview.installedVersion).toBe('1.0.0');
    expect(preview.newGrants).toEqual([newGrant]);
    expect(preview.schemaChanges[0]).toMatchObject({
      schemaId: 'crm.customers',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      suggestedBump: 'major',
      breaking: true,
    });
    expect(preview.schemaChanges[0]!.changes.length).toBeGreaterThan(0);
    expect(preview).toMatchObject({ requiresApproval: true, applied: false });

    const after = openControlDb(paths.controlDb).db;
    try {
      expect(createAppRegistry(after).getActiveRelease()?.releaseId).toBe(releaseId);
      expect(listSchemaVersions(after, 'crm.customers').map((v) => v.version)).toEqual(['1.0.0']);
    } finally {
      after.close();
    }
  }, 60_000);

  it('catalog export derives persona roles from the stored user and filters by policy', async () => {
    const dir = tempDir('p14-cat-');
    const root = join(dir, 'ws');
    await crmWorkspace(root);
    const paths = workspacePaths(root);
    const { db } = openControlDb(paths.controlDb);
    try {
      const viewer = createPersona(db, { displayName: 'Vee', role: 'viewer' });
      const dev = createPersona(db, { displayName: 'Dee', role: 'developer' });
      const asViewer = await exportAuthorizedCatalog({
        controlDb: db,
        paths,
        outDir: join(dir, 'viewer'),
        subject: { userId: viewer.id, roleIds: ['owner', 'viewer'] },
      });
      const viewerCatalog = JSON.parse(
        readFileSync(join(dir, 'viewer', 'catalog.json'), 'utf8'),
      ) as {
        schemas: unknown[];
        grants: Array<{ subjectId: string }>;
      };
      expect(asViewer.filtered).toBe(true);
      expect(viewerCatalog.schemas).toEqual([]);
      expect(viewerCatalog.grants.every((g) => g.subjectId === 'viewer')).toBe(true);

      await exportAuthorizedCatalog({
        controlDb: db,
        paths,
        outDir: join(dir, 'dev'),
        subject: { userId: dev.id },
      });
      const devCatalog = JSON.parse(readFileSync(join(dir, 'dev', 'catalog.json'), 'utf8')) as {
        schemas: Array<{ id: string }>;
      };
      expect(devCatalog.schemas.map((s) => s.id)).toContain('crm.customers');

      await expect(
        exportAuthorizedCatalog({
          controlDb: db,
          paths,
          outDir: join(dir, 'ghost'),
          subject: { userId: 'usr_ghost' },
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const catalogText = readFileSync(join(dir, 'dev', 'catalog.json'), 'utf8');
      expect(catalogText).not.toMatch(/token_hash|pxc_/);
    } finally {
      db.close();
    }
  }, 60_000);
});

describe('phase14 cross-workspace isolation + offline (14.10)', () => {
  it('never guesses between workspaces; explicit --workspace required when ambiguous', async () => {
    const dir = tempDir('p14-iso-');
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    initWorkspace(a, { name: 'A' });
    initWorkspace(b, { name: 'B' });

    const fromA = await cli(a, ['status']);
    expect(fromA.code).toBe(0);
    expect(fromA.body.data.workspaceId).toMatch(/^ws_/);
    const idA = fromA.body.data.workspaceId as string;

    const fromB = await cli(b, ['status']);
    expect(fromB.body.data.workspaceId).not.toBe(idA);

    // Operating on B while cwd is A requires --workspace (already passed by helper)
    const cross = capture(a);
    const code = await runCli(['status', '--workspace', b, '--json'], commands, cross.io);
    expect(code).toBe(0);
    expect(cross.json().data.workspaceId).toBe(fromB.body.data.workspaceId);

    // Offline: export works with runner stopped
    const bundle = join(dir, 'offline.bundle');
    await exportWorkspaceBundle({ workspaceRoot: a, destDir: bundle, dataMode: 'none' });
    expect(existsSync(join(bundle, 'manifest.json'))).toBe(true);
  });
});

describe('phase14 doctor + logs flags still wired (14.09)', () => {
  it('doctor and logs --help remain available', async () => {
    const root = join(tempDir('p14-doc-'), 'ws');
    initWorkspace(root);
    const d = await cli(root, ['doctor']);
    expect([0, 1]).toContain(d.code);
    expect(d.body.data.checks).toBeDefined();

    const help = capture(root);
    expect(await runCli(['logs', '--help'], commands, help.io)).toBe(0);
    expect(help.joined()).toContain('--follow');
  });
});

describe('phase14 logs --follow streams appended lines (14.09)', () => {
  it('prints the tail, then streams lines appended while following, until aborted', async () => {
    const root = join(tempDir('p14-follow-'), 'ws');
    initWorkspace(root);
    const logFile = join(workspacePaths(root).logsDir, 'runner.log');
    const line = (n: number) => JSON.stringify({ msg: `line-${n}` });
    writeFileSync(logFile, `${line(1)}\n${line(2)}\n`);

    const controller = new AbortController();
    const out: string[] = [];
    const io: CliIo = {
      stdout: (t) => out.push(t),
      stderr: () => undefined,
      cwd: () => root,
      env: {},
      signal: controller.signal,
    };
    const running = runCli(['logs', '--follow', '--lines', '1', '--workspace', root], commands, io);

    const waitFor = async (needle: string) => {
      const deadline = Date.now() + 5000;
      while (!out.join('').includes(needle)) {
        if (Date.now() > deadline)
          throw new Error(`timed out waiting for ${needle}: ${out.join('')}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    await waitFor('line-2'); // tail of 1 line
    expect(out.join('')).not.toContain('line-1');

    appendFileSync(logFile, `${line(3)}\n`);
    await waitFor('line-3');
    appendFileSync(logFile, `${line(4)}\n`);
    await waitFor('line-4');

    controller.abort();
    expect(await running).toBe(0);
    const text = out.join('');
    expect(text.indexOf('line-2')).toBeLessThan(text.indexOf('line-3'));
    expect(text.indexOf('line-3')).toBeLessThan(text.indexOf('line-4'));
    // each line streamed exactly once
    expect(text.match(/line-3/g)).toHaveLength(1);
  }, 20_000);

  it('--follow with --json still streams, then emits the envelope', async () => {
    const root = join(tempDir('p14-follow-json-'), 'ws');
    initWorkspace(root);
    const logFile = join(workspacePaths(root).logsDir, 'runner.log');
    writeFileSync(logFile, `${JSON.stringify({ msg: 'first' })}\n`);
    const controller = new AbortController();
    const out: string[] = [];
    const io: CliIo = {
      stdout: (t) => out.push(t),
      stderr: () => undefined,
      cwd: () => root,
      env: {},
      signal: controller.signal,
    };
    const running = runCli(['logs', '--follow', '--json', '--workspace', root], commands, io);
    appendFileSync(logFile, `${JSON.stringify({ msg: 'second' })}\n`);
    const deadline = Date.now() + 5000;
    while (!out.join('').includes('second') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    controller.abort();
    expect(await running).toBe(0);
    const text = out.join('');
    expect(text).toContain('"msg":"first"');
    expect(text).toContain('"msg":"second"');
    expect(text.trim().split('\n').at(-1)).toBe(
      JSON.stringify({ ok: true, data: { followed: true } }),
    );
  }, 20_000);
});

describe('phase14 mock data mode: synthetic relational fixtures (14.07)', () => {
  async function shopWorkspace(root: string): Promise<void> {
    initWorkspace(root, { name: 'shop' });
    const paths = workspacePaths(root);
    const { db } = openControlDb(paths.controlDb);
    const manager = new BusinessDatabaseManager({
      controlDb: db,
      databasesDir: paths.databasesDir,
    });
    try {
      createLogicalDatabase(db, { alias: 'shop', databasesDir: paths.databasesDir });
      const ir = canonicalizeSchema(
        defineSchema({
          id: 'shop.core',
          version: '1.0.0',
          tables: {
            orgs: table('orgs', {
              id: 'tbl_org',
              primaryKey: ['fld_org_id'],
              fields: {
                id: t.uuid({ id: 'fld_org_id' }).unique(),
                name: t.text({ id: 'fld_org_name' }),
              },
            }),
            customers: table('customers', {
              id: 'tbl_customer',
              primaryKey: ['fld_cust_id'],
              fields: {
                id: t.uuid({ id: 'fld_cust_id' }).unique(),
                name: t.text({ id: 'fld_cust_name' }),
                status: t.enum({ id: 'fld_cust_status', values: ['active', 'inactive'] }),
                vip: t.boolean({ id: 'fld_cust_vip' }),
                orgId: t
                  .uuid({ id: 'fld_cust_org' })
                  .nullable()
                  .references({ kind: 'same-db', tableId: 'tbl_org', onDelete: 'set-null' }),
              },
            }),
            orders: table('orders', {
              id: 'tbl_order',
              primaryKey: ['fld_order_id'],
              fields: {
                id: t.uuid({ id: 'fld_order_id' }).unique(),
                customerId: t
                  .uuid({ id: 'fld_order_cust' })
                  .references({ kind: 'same-db', tableId: 'tbl_customer', onDelete: 'cascade' }),
                total: t.decimal({ id: 'fld_order_total', precision: 10, scale: 2 }),
                placedAt: t.timestamp({ id: 'fld_order_placed' }),
                dueOn: t.date({ id: 'fld_order_due' }),
                meta: t.json({ id: 'fld_order_meta' }).nullable(),
                code: t.text({ id: 'fld_order_code' }),
                qty: t.integer({ id: 'fld_order_qty' }),
              },
              checks: [
                {
                  id: 'chk_order_code_len',
                  constraint: check.length('fld_order_code', { max: 6 }),
                },
              ],
            }),
          },
        }),
      );
      await publishSchemaVersion(db, ir, { createdBy: 'test' });
      await deploySchema(manager, db, {
        databaseAlias: 'shop',
        schemaId: 'shop.core',
        version: '1.0.0',
      });
    } finally {
      await manager.closeAll();
      db.close();
    }
  }

  it('emits a few related placeholder rows with stable fake IDs, never real data, and they seed cleanly', async () => {
    const dir = tempDir('p14-mock-');
    const root = join(dir, 'ws');
    await shopWorkspace(root);

    // Real (PII-looking) row in the source: must never reach the mock bundle.
    const realId = '11111111-2222-4333-8444-555555555555';
    const src = openDatabase(businessFile(root, 'shop'), { wal: false });
    try {
      src
        .prepare(
          `INSERT INTO "tbl_org_g1" ("fld_org_id", "fld_org_name") VALUES (?, 'Real Person Inc')`,
        )
        .run(realId);
    } finally {
      src.close();
    }

    const a = await exportWorkspaceBundle({
      workspaceRoot: root,
      destDir: join(dir, 'a.bundle'),
      dataMode: 'mock',
    });
    const b = await exportWorkspaceBundle({
      workspaceRoot: root,
      destDir: join(dir, 'b.bundle'),
      dataMode: 'mock',
    });
    const textA = readFileSync(join(dir, 'a.bundle', 'data', 'shop.json'), 'utf8');
    const textB = readFileSync(join(dir, 'b.bundle', 'data', 'shop.json'), 'utf8');
    expect(textA).toBe(textB); // stable fake IDs and values across exports
    expect(textA).not.toContain('Real Person');
    expect(textA).not.toContain(realId);

    const data = JSON.parse(textA) as {
      mode: string;
      anonymizationClaim: boolean;
      tables: Record<string, Array<Record<string, unknown>>>;
    };
    expect(data.mode).toBe('mock');
    expect(data.anonymizationClaim).toBe(false);
    const orgs = data.tables['tbl_org_g1']!;
    const customers = data.tables['tbl_customer_g1']!;
    const orders = data.tables['tbl_order_g1']!;
    expect([orgs.length, customers.length, orders.length]).toEqual([3, 3, 3]);

    // Parents appear before children so a seed can run with foreign keys enforced.
    const order = Object.keys(data.tables);
    expect(order.indexOf('tbl_org_g1')).toBeLessThan(order.indexOf('tbl_customer_g1'));
    expect(order.indexOf('tbl_customer_g1')).toBeLessThan(order.indexOf('tbl_order_g1'));

    // Relations: every foreign key points at a generated parent row.
    const orgIds = new Set(orgs.map((r) => r['fld_org_id']));
    const custIds = new Set(customers.map((r) => r['fld_cust_id']));
    expect(customers.every((r) => orgIds.has(r['fld_cust_org']))).toBe(true);
    expect(orders.every((r) => custIds.has(r['fld_order_cust']))).toBe(true);
    // IDs are distinct, UUID-shaped, and the revision column (has default) is not emitted.
    expect(orgIds.size).toBe(3);
    expect(String(orgs[0]!['fld_org_id'])).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(Object.keys(orders[0]!)).not.toContain('_rev');
    // Type-correct placeholder values (maxLength clamp, enum, boolean).
    expect(String(orders[0]!['fld_order_code']).length).toBeLessThanOrEqual(6);
    expect(['active', 'inactive']).toContain(customers[0]!['fld_cust_status']);
    expect([0, 1]).toContain(customers[0]!['fld_cust_vip']);

    expect(a.manifest.dataMode).toBe('mock');
    expect(
      a.manifest.notes.some((n) => /shop\.tbl_order_g1 exported 3 synthetic row/.test(n)),
    ).toBe(true);
    expect(a.manifest.notes.some((n) => /empty synthetic placeholder/.test(n))).toBe(false);
    expect(b.manifest.checksums.find((c) => c.path === 'data/shop.json')?.sha256).toBe(
      a.manifest.checksums.find((c) => c.path === 'data/shop.json')?.sha256,
    );

    // Import mock bundle, deploy the schema, then seed the review fixture: all rows insert, none
    // report a missing relation.
    const imported = await importWorkspaceBundle({
      bundleDir: join(dir, 'a.bundle'),
      directory: join(dir, 'copy'),
    });
    expect(imported.ok, JSON.stringify(imported.issues)).toBe(true);
    const copyPaths = workspacePaths(join(dir, 'copy'));
    const { db } = openControlDb(copyPaths.controlDb);
    const manager = new BusinessDatabaseManager({
      controlDb: db,
      databasesDir: copyPaths.databasesDir,
    });
    try {
      await deploySchema(manager, db, {
        databaseAlias: 'shop',
        schemaId: 'shop.core',
        version: '1.0.0',
      });
      await manager.closeAll();
      const report = await seedDatabaseFromFixture({
        controlDb: db,
        paths: copyPaths,
        alias: 'shop',
        fixturePath: join(copyPaths.stateDir, 'import-review', 'data', 'shop.json'),
      });
      expect(report.tables.map((x) => [x.name, x.inserted])).toEqual([
        ['tbl_org_g1', 3],
        ['tbl_customer_g1', 3],
        ['tbl_order_g1', 3],
      ]);
      expect(
        report.tables.every((x) => x.missingRelations.length === 0 && x.conflicts.length === 0),
      ).toBe(true);
    } finally {
      db.close();
    }
  }, 60_000);
});

describe('phase14 storage blobs are reported as omitted, not silently dropped (14.05)', () => {
  it('records a structured omission in the manifest and warns on import', async () => {
    const dir = tempDir('p14-storage-');
    const root = join(dir, 'ws');
    await crmWorkspace(root);
    const paths = workspacePaths(root);
    const { db } = openControlDb(paths.controlDb);
    try {
      db.exec(`INSERT INTO storage_blobs (digest, size_bytes, content_type, created_at)
               VALUES ('sha256:aa', 10, 'text/plain', '2026-01-01T00:00:00.000Z'),
                      ('sha256:bb', 5, 'text/plain', '2026-01-01T00:00:00.000Z')`);
      db.exec(`INSERT INTO storage_files (id, installation_id, app_id, digest, file_name, content_type, size_bytes, created_at)
               VALUES ('f1', 'inst_1', 'crm', 'sha256:aa', 'secret-name.txt', 'text/plain', 10, '2026-01-01T00:00:00.000Z'),
                      ('f2', 'inst_2', 'crm', 'sha256:bb', 'other.txt', 'text/plain', 5, '2026-01-01T00:00:00.000Z')`);
    } finally {
      db.close();
    }

    const none = await exportWorkspaceBundle({
      workspaceRoot: root,
      destDir: join(dir, 'none.bundle'),
      dataMode: 'none',
    });
    expect(none.manifest.omissions).toEqual([
      expect.objectContaining({
        kind: 'storage-blobs',
        fileCount: 2,
        totalBytes: 15,
        installations: 2,
        metadataRowsInBundle: false,
      }),
    ]);
    // Counts only: file names never leak into the bundle.
    expect(readFileSync(join(dir, 'none.bundle', 'manifest.json'), 'utf8')).not.toContain(
      'secret-name',
    );

    const snap = await exportWorkspaceBundle({
      workspaceRoot: root,
      destDir: join(dir, 'snap.bundle'),
      dataMode: 'snapshot',
    });
    expect(snap.manifest.omissions?.[0]).toMatchObject({
      kind: 'storage-blobs',
      metadataRowsInBundle: true,
    });

    const dry = await importWorkspaceBundle({
      bundleDir: join(dir, 'snap.bundle'),
      directory: join(dir, 'copy'),
      dryRun: true,
    });
    expect(dry.ok).toBe(true);
    expect(dry.issues.find((i) => i.code === 'STORAGE_BLOBS_OMITTED')).toMatchObject({
      severity: 'warning',
    });
  }, 60_000);

  it('workspaces without storage files carry no omissions', async () => {
    const dir = tempDir('p14-nostorage-');
    const root = join(dir, 'ws');
    await crmWorkspace(root);
    const r = await exportWorkspaceBundle({
      workspaceRoot: root,
      destDir: join(dir, 'b.bundle'),
      dataMode: 'none',
    });
    expect(r.manifest.omissions).toBeUndefined();
  });
});
