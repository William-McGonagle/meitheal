import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initWorkspace, readRunnerInfo, workspacePaths } from '@meitheal/adapter-local';
import { restoreWorkspace } from '@meitheal/adapter-sqlite';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
let dir: string;
let root: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbc-'));
  root = join(dir, 'ws');
  initWorkspace(root);
});
afterEach(() => {
  const info = readRunnerInfo(workspacePaths(root));
  if (info) {
    try {
      process.kill(info.pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

const cli = (args: string[]) => {
  const r = spawnSync(process.execPath, [BIN, ...args, '--workspace', root], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const j = (s: string) => JSON.parse(s) as { ok: boolean; data?: Json; error?: { code: string } };

describe('database and grant CLI against a real runner process', () => {
  it('creates, lists, inspects and backs up databases; state survives a restart', () => {
    expect(cli(['database', 'list', '--json']).code).toBe(1); // needs a running runner
    expect(cli(['start', '--background', '--json']).code).toBe(0);

    const created = cli(['database', 'create', 'crm', '--json']);
    expect(created.code, created.err + created.out).toBe(0);
    const database = j(created.out).data.database as Json;
    expect(database).toMatchObject({ alias: 'crm', status: 'active' });
    expect(database.id).toMatch(/^db_[0-9a-f]{32}$/);
    expect(JSON.stringify(database)).not.toContain('.sqlite'); // internal filename stays internal

    expect(j(cli(['database', 'create', 'crm', '--json']).out).error?.code).toBe('CONFLICT');
    for (const evil of ['../escape', 'a/b', 'CRM', '.hidden', 'x'.repeat(80), '']) {
      const r = cli(['database', 'create', evil, '--json']);
      expect(r.code, evil).not.toBe(0);
    }
    expect(existsSync(join(dir, 'escape'))).toBe(false);
    expect(cli(['database', 'create', 'billing']).code).toBe(0);

    const listed = j(cli(['database', 'list', '--json']).out).data.databases as Json[];
    expect(listed.map((d) => d.alias).sort()).toEqual(['billing', 'crm']);
    expect(j(cli(['database', 'info', 'crm', '--json']).out).data.database.id).toBe(database.id);
    expect(j(cli(['database', 'info', 'nope', '--json']).out).error?.code).toBe('NOT_FOUND');

    const single = cli(['database', 'backup', 'crm', '--json']);
    expect(single.code, single.err + single.out).toBe(0);
    expect(existsSync(j(single.out).data.destination)).toBe(true);

    const whole = cli(['database', 'backup', '--json']);
    expect(whole.code, whole.err + whole.out).toBe(0);
    const destination = j(whole.out).data.destination as string;
    expect(readdirSync(destination)).toContain('backup-manifest.json');

    // The workspace backup restores into a NEW directory and carries both databases.
    const restored = join(dir, 'restored');
    const report = restoreWorkspace(destination, restored);
    expect(report.workspaceDir).toBe(restored);

    expect(cli(['stop']).code).toBe(0);
    expect(cli(['start', '--background', '--json']).code).toBe(0);
    const after = j(cli(['database', 'list', '--json']).out).data.databases as Json[];
    expect(after.map((d) => d.id).sort()).toEqual(listed.map((d) => d.id).sort());
    expect(cli(['stop']).code).toBe(0);
  }, 120_000);

  it('manages grants from the CLI (default deny; owner built-ins listed; revoke works)', () => {
    expect(cli(['start', '--background', '--json']).code).toBe(0);
    const listed = j(cli(['grant', 'list', '--json']).out).data.grants as Json[];
    expect(listed.some((g) => g.id === 'grant_builtin_owner_workspace')).toBe(true);

    const dee = cli(['user', 'add', 'Dee', '--role', 'member', '--json']);
    const deeId = j(dee.out).data.user.id as string;
    const added = cli([
      'grant',
      'add',
      '--user',
      deeId,
      '--resource',
      'function/crm.customers.list',
      '--ops',
      'invoke',
      '--json',
    ]);
    expect(added.code, added.err + added.out).toBe(0);
    const grantId = j(added.out).data.grant.id as string;
    expect(cli(['grant', 'list']).out).toContain(grantId);
    expect(
      cli([
        'grant',
        'add',
        '--user',
        deeId,
        '--role',
        'member',
        '--resource',
        'workspace',
        '--ops',
        'read',
      ]).code,
    ).toBe(2);
    expect(cli(['grant', 'add', '--user', deeId, '--resource', 'bad', '--ops', 'read']).code).toBe(
      1,
    );
    expect(cli(['grant', 'revoke', grantId]).code).toBe(0);
    expect(cli(['grant', 'list']).out).not.toContain(grantId);
    expect(cli(['grant', 'revoke', 'grant_nope']).code).toBe(1);
    expect(cli(['stop']).code).toBe(0);
  }, 120_000);
});
