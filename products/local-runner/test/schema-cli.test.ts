import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { initWorkspace, readRunnerInfo, workspacePaths } from '@meitheal/adapter-local';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
let dir: string;
let root: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sch-'));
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
    cwd: dir,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const j = (s: string) => JSON.parse(s) as { ok: boolean; data?: Json; error?: { code: string } };

function ir(version: string, variant: 'base' | 'additive' | 'breaking') {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version,
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
            name: t.text({ id: 'fld_name' }),
            ...(variant === 'additive' ? { note: t.text({ id: 'fld_note' }).nullable() } : {}),
            ...(variant === 'breaking' ? { name2: t.text({ id: 'fld_name2' }) } : {}),
          },
        }),
      },
    }),
  );
}
const write = (name: string, value: unknown) => {
  const path = join(dir, name);
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  return name;
};

describe('schema registry CLI against a real runner process', () => {
  it('publish → list/show/diff → plan (no side effects) → deploy generations → verify; survives restart', () => {
    expect(cli(['schema', 'list', '--json']).code).toBe(1); // needs a runner
    expect(cli(['start', '--background', '--json']).code).toBe(0);
    expect(cli(['database', 'create', 'crm']).code).toBe(0);

    const v1 = cli(['schema', 'publish', write('v1.json', ir('1.0.0', 'base')), '--json']);
    expect(v1.code, v1.err + v1.out).toBe(0);
    expect(j(v1.out).data.digest).toMatch(/^sha256:/);
    expect(cli(['schema', 'publish', 'v1.json', '--json']).code).toBe(0); // idempotent

    // Same version, different content: immutable.
    const clash = cli([
      'schema',
      'publish',
      write('clash.json', ir('1.0.0', 'additive')),
      '--json',
    ]);
    expect(j(clash.out).error?.code).toBe('CONFLICT');
    // A change that needs a bigger bump than the version gives is refused.
    const tooSmall = cli([
      'schema',
      'publish',
      write('bad.json', ir('1.0.1', 'breaking')),
      '--json',
    ]);
    expect(tooSmall.code).toBe(1);

    const v11 = cli(['schema', 'publish', write('v11.json', ir('1.1.0', 'additive')), '--json']);
    expect(v11.code, v11.err + v11.out).toBe(0);

    expect(cli(['schema', 'list']).out).toContain('crm.customers  1.0.0, 1.1.0');
    expect(cli(['schema', 'show', 'crm.customers']).out).toContain('crm.customers@1.1.0');
    expect(cli(['schema', 'show', 'crm.customers@1.0.0']).out).toContain(
      'customers (tbl_customer)',
    );
    expect(j(cli(['schema', 'show', 'nope', '--json']).out).error?.code).toBe('NOT_FOUND');
    const diff = j(cli(['schema', 'diff', 'crm.customers', '1.0.0', '1.1.0', '--json']).out);
    expect(diff.data.diff.suggestedBump).toBe('minor');

    const plan = cli(['migration', 'plan', 'crm.customers@1.0.0', '--database', 'crm']);
    expect(plan.code, plan.err + plan.out).toBe(0);
    expect(plan.out).toContain('CREATE TABLE');
    expect(plan.out).toContain('tbl_customer_g1');
    // Planning executed nothing: no deployment is recorded.
    expect(cli(['migration', 'plan', 'crm.customers@1.0.0', '--database', 'crm']).out).toContain(
      'generation 1',
    );

    const d1 = cli(['schema', 'deploy', 'crm.customers@1.0.0', '--database', 'crm', '--json']);
    expect(d1.code, d1.err + d1.out).toBe(0);
    const d2 = cli(['schema', 'deploy', 'crm.customers@1.1.0', '--database', 'crm', '--json']);
    expect(j(d2.out).data.deployment.physicalGeneration).toBe(2);
    const dep2 = j(d2.out).data.deployment.id as string;
    expect(cli(['schema', 'verify', dep2]).out).toContain('OK');

    expect(cli(['schema', 'deploy', 'crm.customers@9.9.9', '--database', 'crm']).code).toBe(1);
    expect(cli(['schema', 'deploy', 'crm.customers@1.0.0', '--database', 'ghost']).code).toBe(1);
    expect(cli(['schema', 'deploy', 'crm.customers', '--database', 'crm']).code).toBe(2);
    expect(cli(['schema', 'deploy', 'crm.customers@1.0.0']).code).toBe(2);

    expect(cli(['stop']).code).toBe(0);
    expect(cli(['start', '--background', '--json']).code).toBe(0);
    expect(cli(['schema', 'list']).out).toContain('crm.customers  1.0.0, 1.1.0');
    expect(cli(['schema', 'verify', dep2]).out).toContain('OK');
    expect(cli(['stop']).code).toBe(0);
  }, 180_000);

  it('rejects hostile or malformed definitions without storing anything', () => {
    expect(cli(['start', '--background', '--json']).code).toBe(0);
    const bad = (name: string, content: unknown) =>
      cli(['schema', 'publish', write(name, content), '--json']);

    expect(j(bad('notjson.json', '{nope').out).error?.code).toBe('VALIDATION_FAILED');
    expect(j(bad('empty.json', {}).out).error?.code).toBe('VALIDATION_FAILED');
    const evil = JSON.parse(JSON.stringify(ir('1.0.0', 'base'))) as Json;
    evil.tables[0].name = "x'; DROP TABLE users;--";
    expect(bad('evil.json', evil).code).toBe(1);
    const extra = { ...JSON.parse(JSON.stringify(ir('1.0.0', 'base'))), sql: 'DROP TABLE x' };
    expect(bad('extra.json', extra).code).toBe(1);
    expect(bad('huge.json', 'x'.repeat(500 * 1024)).code).toBe(1);
    expect(cli(['schema', 'publish', 'missing.json']).code).toBe(1);
    expect(cli(['schema', 'list']).out).toContain('No schemas published');
    expect(cli(['stop']).code).toBe(0);
  }, 120_000);
});
