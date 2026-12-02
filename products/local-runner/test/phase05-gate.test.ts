import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lit, q } from '@meitheal/query';
import { canonicalizeSchema, defineSchema, t, table } from '@meitheal/schema';
import { openDatabase } from '@meitheal/adapter-sqlite';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { commands, runCli, startRunner, type RunningRunner } from '../src/index.js';
import { httpCall, type Json } from './http-helpers.js';

/**
 * Phase 05 exit gate: v1+v2 consumers share one dataset after migration; unsafe changes
 * are blocked; crash/restart recovery and restore work end-to-end through the runner.
 *
 * CLI is exercised via in-process `runCli` (same command table as `platform`) so the
 * runner event loop can answer adminCall while the command runs. spawnSync would deadlock
 * an in-process listener.
 */

const T = 'tbl_customer';
const [ID, NAME, ACTIVE, STATUS, INDUSTRY, EMAIL] = [
  'fld_id',
  'fld_name',
  'fld_active',
  'fld_status',
  'fld_industry',
  'fld_email',
] as const;

const SCHEMA_ID = 'crm.customers';
const V1 = '1.0.0';
const V2 = '2.0.0';

const schemaV1 = canonicalizeSchema(
  defineSchema({
    id: SCHEMA_ID,
    version: V1,
    tables: {
      customers: table('customers', {
        id: T,
        primaryKey: [ID],
        fields: {
          id: t.uuid({ id: ID }).unique().default('uuid'),
          name: t.text({ id: NAME }),
          active: t.boolean({ id: ACTIVE }),
        },
      }),
    },
  }),
);

const schemaV2 = canonicalizeSchema(
  defineSchema({
    id: SCHEMA_ID,
    version: V2,
    tables: {
      customers: table('customers', {
        id: T,
        primaryKey: [ID],
        fields: {
          id: t.uuid({ id: ID }).unique().default('uuid'),
          companyName: t.text({ id: NAME }),
          status: t.enum({
            id: STATUS,
            values: ['active', 'inactive', 'suspended'],
          }),
          industry: t.text({ id: INDUSTRY }).nullable(),
        },
      }),
    },
  }),
);

const statusMappings = [
  {
    tableId: T,
    columns: [
      {
        targetFieldId: STATUS,
        from: {
          map: ACTIVE,
          cases: [
            { from: true, to: 'active' },
            { from: false, to: 'inactive' },
          ],
          default: 'inactive',
        },
      },
    ],
  },
];

const adapterMappings = {
  fields: [
    {
      consumerTableId: T,
      consumerFieldId: ACTIVE,
      mapping: {
        kind: 'map' as const,
        physicalFieldId: STATUS,
        cases: [
          {
            from: { type: 'text' as const, value: 'active' },
            to: { type: 'boolean' as const, value: true },
          },
          {
            from: { type: 'text' as const, value: 'inactive' },
            to: { type: 'boolean' as const, value: false },
          },
        ],
        default: { type: 'boolean' as const, value: false },
      },
    },
  ],
};

const UUIDS = {
  a: '00000000-0000-4000-8000-000000000001',
  b: '00000000-0000-4000-8000-000000000002',
  c: '00000000-0000-4000-8000-000000000003',
  d: '00000000-0000-4000-8000-000000000004',
} as const;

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

function tempRoot(prefix: string): { dir: string; root: string; shell: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  const root = join(dir, 'ws');
  const shell = join(dir, 'shell');
  initWorkspace(root);
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<title>s</title>');
  return { dir, root, shell };
}

async function boot(
  root: string,
  shell: string,
  extra: {
    migrationTestHooks?: {
      failBeforeStep?: 'backup' | 'expand' | 'backfill' | 'validate' | 'activate' | 'contract';
    };
  } = {},
): Promise<{ runner: RunningRunner; key: string }> {
  const runner = await startRunner({
    root,
    shutdownGraceMs: 300,
    testMode: true,
    shellDir: shell,
    ...(extra.migrationTestHooks !== undefined
      ? { migrationTestHooks: extra.migrationTestHooks }
      : {}),
  });
  runners.push(runner);
  const key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  return { runner, key };
}

const admin = (runner: RunningRunner, key: string, method: string, path: string, body?: unknown) =>
  httpCall(runner.port, method, path, { body, headers: { authorization: `Bearer ${key}` } });

interface Session {
  cookie: string;
  csrf: string;
}

async function ownerSession(runner: RunningRunner, key: string): Promise<Session> {
  const ex = await admin(runner, key, 'POST', '/_admin/exchange', {});
  const login = await httpCall(runner.port, 'POST', '/auth/exchange', {
    headers: { origin: runner.url },
    body: { code: ex.body.data.code },
  });
  return {
    cookie: (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!,
    csrf: login.body.data.csrfToken,
  };
}

const dataQuery = (
  runner: RunningRunner,
  s: Session,
  query: unknown,
  opts: { consumerVersion?: string } = {},
) =>
  httpCall(runner.port, 'POST', '/api/data/query', {
    headers: { cookie: s.cookie, origin: runner.url, 'x-csrf-token': s.csrf },
    body: {
      database: 'crm',
      schemaId: SCHEMA_ID,
      query,
      ...(opts.consumerVersion !== undefined ? { consumerVersion: opts.consumerVersion } : {}),
    },
  });

async function cli(root: string, cwd: string, args: string[]) {
  let out = '';
  let err = '';
  const code = await runCli([...args, '--workspace', root], commands, {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    cwd: () => cwd,
    env: process.env,
  });
  return { code, out, err };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Parsed = { ok: boolean; data?: any; error?: { code: string; message: string } };
const j = (s: string) => JSON.parse(s) as Parsed;

async function publishAndDeployV1(runner: RunningRunner, key: string): Promise<void> {
  expect((await admin(runner, key, 'POST', '/_admin/databases', { alias: 'crm' })).status).toBe(
    201,
  );
  expect(
    (await admin(runner, key, 'POST', '/_admin/schemas/publish', { definition: schemaV1 })).status,
  ).toBe(201);
  expect(
    (await admin(runner, key, 'POST', '/_admin/schemas/publish', { definition: schemaV2 })).status,
  ).toBe(201);
  const dep = await admin(runner, key, 'POST', '/_admin/schemas/deploy', {
    database: 'crm',
    schemaId: SCHEMA_ID,
    version: V1,
  });
  expect(dep.status, JSON.stringify(dep.body)).toBe(201);
}

function v1Create(id: string, name: string, active: boolean) {
  return q.create(T, {
    [ID]: lit.uuid(id),
    [NAME]: lit.text(name),
    [ACTIVE]: lit.boolean(active),
  });
}

function v2Create(
  id: string,
  companyName: string,
  status: 'active' | 'inactive' | 'suspended',
  industry: string | null = null,
) {
  return q.create(T, {
    [ID]: lit.uuid(id),
    [NAME]: lit.text(companyName),
    [STATUS]: lit.text(status),
    [INDUSTRY]: industry === null ? lit.null() : lit.text(industry),
  });
}

describe('Phase 05 exit gate', () => {
  it('(a–c,g) migrate via CLI; dual consumers share data; rollback needs acknowledgement', async () => {
    const { dir, root, shell } = tempRoot('p05-main-');
    const { runner, key } = await boot(root, shell);
    await publishAndDeployV1(runner, key);

    const owner = await ownerSession(runner, key);
    const seed = await dataQuery(runner, owner, v1Create(UUIDS.a, 'Acme', true));
    expect(seed.status, JSON.stringify(seed.body)).toBe(200);
    const seed2 = await dataQuery(runner, owner, v1Create(UUIDS.b, 'Beta', false));
    expect(seed2.status).toBe(200);

    const mappingsFile = join(dir, 'mig-mappings.json');
    writeFileSync(mappingsFile, JSON.stringify(statusMappings));

    const dry = await cli(root, dir, [
      'migration',
      'dry-run',
      `${SCHEMA_ID}@${V2}`,
      '--database',
      'crm',
      '--mappings',
      mappingsFile,
      '--json',
    ]);
    expect(dry.code, dry.err + dry.out).toBe(0);
    expect(j(dry.out).data.plan.toVersion).toBe(V2);

    const run = await cli(root, dir, [
      'migration',
      'run',
      `${SCHEMA_ID}@${V2}`,
      '--database',
      'crm',
      '--mappings',
      mappingsFile,
      '--json',
    ]);
    expect(run.code, run.err + run.out).toBe(0);
    const runBody = j(run.out);
    expect(runBody.data.run.status).toBe('completed');
    const runId = runBody.data.run.id as string;

    const adapter = await admin(runner, key, 'POST', '/_admin/adapters', {
      schemaId: SCHEMA_ID,
      fromVersion: V1,
      toVersion: V2,
      mappings: adapterMappings,
    });
    expect(adapter.status, JSON.stringify(adapter.body)).toBe(201);

    // v1 consumer sees migrated rows
    const v1List = await dataQuery(runner, owner, q.findMany(T), { consumerVersion: V1 });
    expect(v1List.status, JSON.stringify(v1List.body)).toBe(200);
    expect(v1List.body.data.adapted).toEqual({ consumerVersion: V1, physicalVersion: V2 });
    const v1Rows = v1List.body.data.result.rows as Json[];
    expect(v1Rows).toHaveLength(2);
    const byId = Object.fromEntries(v1Rows.map((r) => [r[ID], r]));
    expect(byId[UUIDS.a][ACTIVE]).toBe(true);
    expect(byId[UUIDS.a][NAME]).toBe('Acme');
    expect(byId[UUIDS.b][ACTIVE]).toBe(false);

    // v2 consumer sees same dataset
    const v2List = await dataQuery(runner, owner, q.findMany(T), { consumerVersion: V2 });
    expect(v2List.status).toBe(200);
    const v2Rows = v2List.body.data.result.rows as Json[];
    expect(v2Rows).toHaveLength(2);
    const v2ById = Object.fromEntries(v2Rows.map((r) => [r[ID], r]));
    expect(v2ById[UUIDS.a][STATUS]).toBe('active');
    expect(v2ById[UUIDS.a][NAME]).toBe('Acme');

    // Write via v1, visible to v2
    const v1Write = await dataQuery(
      runner,
      owner,
      q.update(T, lit.uuid(UUIDS.a), { [ACTIVE]: lit.boolean(false) }),
      { consumerVersion: V1 },
    );
    expect(v1Write.status, JSON.stringify(v1Write.body)).toBe(200);
    const v2See = await dataQuery(runner, owner, q.findById(T, lit.uuid(UUIDS.a)));
    expect(v2See.body.data.result.row[STATUS]).toBe('inactive');

    // Write via v2, visible to v1
    const v2Write = await dataQuery(runner, owner, v2Create(UUIDS.c, 'Gamma', 'suspended', 'ops'));
    expect(v2Write.status, JSON.stringify(v2Write.body)).toBe(200);
    const v1See = await dataQuery(runner, owner, q.findById(T, lit.uuid(UUIDS.c)), {
      consumerVersion: V1,
    });
    expect(v1See.body.data.result.row[ACTIVE]).toBe(false);
    expect(v1See.body.data.result.row[NAME]).toBe('Gamma');

    // (g) rollback refused after post-activation writes without acknowledgement
    const refused = await cli(root, dir, ['migration', 'rollback', runId, '--json']);
    expect(refused.code).toBe(1);
    expect(j(refused.out).error?.code).toBe('CONFLICT');

    const listed = await cli(root, dir, ['migration', 'list', '--json']);
    expect(listed.code).toBe(0);
    expect(j(listed.out).data.runs.some((r: Json) => r.id === runId)).toBe(true);

    const status = await cli(root, dir, ['migration', 'status', runId, '--json']);
    expect(status.code).toBe(0);
    expect(j(status.out).data.run.status).toBe('completed');

    // DDL preview command still works (collision-free naming)
    const plan = await cli(root, dir, [
      'migration',
      'plan',
      `${SCHEMA_ID}@${V2}`,
      '--database',
      'crm',
    ]);
    expect(plan.code, plan.err + plan.out).toBe(0);
    expect(plan.out).toContain('CREATE TABLE');
  }, 30_000);

  it('(d) unsafe changes fail before activation; old generation keeps serving', async () => {
    const { dir, root, shell } = tempRoot('p05-unsafe-');
    const { runner, key } = await boot(root, shell);
    await publishAndDeployV1(runner, key);
    const owner = await ownerSession(runner, key);
    expect((await dataQuery(runner, owner, v1Create(UUIDS.a, 'Acme', true))).status).toBe(200);

    // Missing mapping for bool→status
    const missing = await admin(runner, key, 'POST', '/_admin/migrations/run', {
      database: 'crm',
      schemaId: SCHEMA_ID,
      toVersion: V2,
    });
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe('VALIDATION_FAILED');

    const stillV1 = await dataQuery(runner, owner, q.findMany(T));
    expect(stillV1.status).toBe(200);
    expect(stillV1.body.data.result.rows[0][ACTIVE]).toBe(true);
    expect(stillV1.body.data.result.rows[0][STATUS]).toBeUndefined();

    // Unique-violating data: deploy email schema with duplicates, then migrate to unique email
    const emailV1 = canonicalizeSchema(
      defineSchema({
        id: 'crm.mail',
        version: '1.0.0',
        tables: {
          customers: table('customers', {
            id: 'tbl_mail',
            primaryKey: [ID],
            fields: {
              id: t.uuid({ id: ID }).unique(),
              email: t.text({ id: EMAIL }),
            },
          }),
        },
      }),
    );
    const emailV2 = canonicalizeSchema(
      defineSchema({
        id: 'crm.mail',
        version: '2.0.0',
        tables: {
          customers: table('customers', {
            id: 'tbl_mail',
            primaryKey: [ID],
            fields: {
              id: t.uuid({ id: ID }).unique(),
              email: t.text({ id: EMAIL }),
            },
            indexes: [{ id: 'idx_email', fields: [EMAIL], unique: true }],
          }),
        },
      }),
    );
    expect((await admin(runner, key, 'POST', '/_admin/databases', { alias: 'mail' })).status).toBe(
      201,
    );
    expect(
      (await admin(runner, key, 'POST', '/_admin/schemas/publish', { definition: emailV1 })).status,
    ).toBe(201);
    expect(
      (await admin(runner, key, 'POST', '/_admin/schemas/publish', { definition: emailV2 })).status,
    ).toBe(201);
    expect(
      (
        await admin(runner, key, 'POST', '/_admin/schemas/deploy', {
          database: 'mail',
          schemaId: 'crm.mail',
          version: '1.0.0',
        })
      ).status,
    ).toBe(201);

    const mailSession = await ownerSession(runner, key);
    const mk = (id: string, email: string) =>
      httpCall(runner.port, 'POST', '/api/data/query', {
        headers: {
          cookie: mailSession.cookie,
          origin: runner.url,
          'x-csrf-token': mailSession.csrf,
        },
        body: {
          database: 'mail',
          schemaId: 'crm.mail',
          query: q.create('tbl_mail', {
            [ID]: lit.uuid(id),
            [EMAIL]: lit.text(email),
          }),
        },
      });
    expect((await mk(UUIDS.a, 'dup@ex.com')).status).toBe(200);
    expect((await mk(UUIDS.b, 'dup@ex.com')).status).toBe(200);

    const uniqueFail = await admin(runner, key, 'POST', '/_admin/migrations/run', {
      database: 'mail',
      schemaId: 'crm.mail',
      toVersion: '2.0.0',
    });
    expect(uniqueFail.status).toBeGreaterThanOrEqual(400);
    expect(['VALIDATION_FAILED', 'CONFLICT', 'INTERNAL']).toContain(uniqueFail.body.error.code);

    const active = await admin(runner, key, 'POST', '/_admin/schemas/deployments', {
      database: 'mail',
      schemaId: 'crm.mail',
    });
    const deployments = active.body.data.deployments as Json[];
    const live = deployments.find((d) => d.status === 'active');
    expect(live?.version).toBe('1.0.0');
    expect(live?.physicalGeneration).toBe(1);
    void dir;
  }, 30_000);

  it('(e) interrupted migration recovers on restart to a consistent generation', async () => {
    const { root, shell } = tempRoot('p05-crash-');
    const first = await boot(root, shell, {
      migrationTestHooks: { failBeforeStep: 'activate' },
    });
    await publishAndDeployV1(first.runner, first.key);
    const owner = await ownerSession(first.runner, first.key);
    expect((await dataQuery(first.runner, owner, v1Create(UUIDS.a, 'Acme', true))).status).toBe(
      200,
    );

    const failed = await admin(first.runner, first.key, 'POST', '/_admin/migrations/run', {
      database: 'crm',
      schemaId: SCHEMA_ID,
      toVersion: V2,
      mappings: statusMappings,
    });
    expect(failed.status).toBeGreaterThanOrEqual(400);

    const mid = await dataQuery(first.runner, owner, q.findMany(T));
    expect(mid.status).toBe(200);
    // Still serving; generation must be single coherent binding (v1 until activate).
    expect(mid.body.data.result.rows[0][ACTIVE]).toBe(true);

    await first.runner.stop('inject-crash');
    runners.pop();

    const second = await boot(root, shell);
    const key2 = second.key;
    const owner2 = await ownerSession(second.runner, key2);

    const list = await admin(second.runner, key2, 'GET', '/_admin/migrations');
    expect(list.status).toBe(200);
    const runs = list.body.data.runs as Json[];
    expect(runs.some((r) => r.status === 'completed')).toBe(true);

    const after = await dataQuery(second.runner, owner2, q.findMany(T));
    expect(after.status).toBe(200);
    // Recovered through activate → serving v2 physical
    expect(after.body.data.result.rows[0][STATUS]).toBe('active');
    expect(after.body.data.result.rows[0][NAME]).toBe('Acme');
    expect(after.body.data.result.rows[0][ACTIVE]).toBeUndefined();
  }, 30_000);

  it('(f) restore writes backup to a new directory with old data; never overwrites live', async () => {
    const { dir, root, shell } = tempRoot('p05-restore-');
    const { runner, key } = await boot(root, shell);
    await publishAndDeployV1(runner, key);
    const owner = await ownerSession(runner, key);
    expect((await dataQuery(runner, owner, v1Create(UUIDS.a, 'Acme', true))).status).toBe(200);

    const mappingsFile = join(dir, 'mappings.json');
    writeFileSync(mappingsFile, JSON.stringify(statusMappings));
    const run = await cli(root, dir, [
      'migration',
      'run',
      `${SCHEMA_ID}@${V2}`,
      '--database',
      'crm',
      '--mappings',
      mappingsFile,
      '--json',
    ]);
    expect(run.code, run.err + run.out).toBe(0);
    const runId = j(run.out).data.run.id as string;

    const noConfirm = await cli(root, dir, [
      'migration',
      'restore',
      runId,
      '--directory-name',
      'restored_crm',
      '--json',
    ]);
    expect(noConfirm.code).toBe(2);

    const restored = await cli(root, dir, [
      'migration',
      'restore',
      runId,
      '--directory-name',
      'restored_crm',
      '--confirm',
      '--json',
    ]);
    expect(restored.code, restored.err + restored.out).toBe(0);
    const restoredPath = j(restored.out).data.restore.restoredPath as string;
    expect(restoredPath).toContain(join('databases', 'restored_crm'));

    const db = openDatabase(restoredPath, { readOnly: true, wal: false });
    try {
      const tables = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'tbl_customer%'`)
        .all() as Array<{ name: string }>;
      expect(tables.some((t) => t.name === 'tbl_customer_g1')).toBe(true);
      const row = db
        .prepare(
          `SELECT fld_name AS name, fld_active AS active FROM tbl_customer_g1 WHERE fld_id = ?`,
        )
        .get(UUIDS.a) as { name: string; active: number } | undefined;
      expect(row?.name).toBe('Acme');
      expect(row?.active).toBe(1);
    } finally {
      db.close();
    }

    // Live still serves v2
    const live = await dataQuery(runner, owner, q.findById(T, lit.uuid(UUIDS.a)));
    expect(live.body.data.result.row[STATUS]).toBe('active');
  }, 30_000);
});
