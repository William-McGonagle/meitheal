#!/usr/bin/env node
/**
 * Phase 17.04 — realistic-fixture benchmarks. NOT part of `pnpm gate`.
 * Thresholds are generous for heavily loaded machines; see docs/performance.md.
 */
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
// Resolve workspace packages from the local-runner package (root has no @meitheal deps).
const require = createRequire(join(root, 'products/local-runner/package.json'));

async function load(specifier) {
  return import(pathToFileURL(require.resolve(specifier)).href);
}

const THRESHOLDS_MS = {
  startup: 15_000,
  pagination: 8_000,
  crossDbBatch: 8_000,
  adapterTranslation: 8_000,
  uiMountAction: 12_000,
  queueThroughput: 10_000,
};

function assertBudget(name, ms, budget) {
  const ok = ms <= budget;
  process.stdout.write(
    `${ok ? 'PASS' : 'FAIL'} ${name}: ${ms.toFixed(1)}ms (budget ${budget}ms)\n`,
  );
  return ok;
}

function httpCall(port, method, path, options = {}) {
  const payload =
    options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const headers = { host: `127.0.0.1:${port}`, ...(options.headers ?? {}) };
  if (payload !== undefined) {
    headers['content-length'] = String(Buffer.byteLength(payload));
    headers['content-type'] ??= 'application/json';
  }
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c.toString()));
      res.on('end', () => {
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function expectOk(res, label = '') {
  if (res.status >= 400) {
    throw new Error(`${label} HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  }
}

async function main() {
  const { initWorkspace, workspacePaths, adminKeyPath } = await load('@meitheal/adapter-local');
  const { startRunner } = await load('@meitheal/local-runner');
  const { canonicalizeSchema, defineSchema, t, table } = await load('@meitheal/schema');
  const { f, lit, q } = await load('@meitheal/query');

  const dir = mkdtempSync(join(tmpdir(), 'bench-'));
  const ws = join(dir, 'ws');
  initWorkspace(ws);
  const shell = join(dir, 'shell');
  mkdirSync(shell);
  writeFileSync(join(shell, 'index.html'), '<title>b</title>');

  const results = {};
  let failed = false;
  let runner;

  try {
    const t0 = performance.now();
    runner = await startRunner({
      root: ws,
      shutdownGraceMs: 300,
      testMode: true,
      shellDir: shell,
    });
    results.startup = performance.now() - t0;
    if (!assertBudget('startup', results.startup, THRESHOLDS_MS.startup)) failed = true;

    const key = readFileSync(adminKeyPath(workspacePaths(ws)), 'utf8').trim();
    const port = runner.port;
    const origin = runner.url;
    const admin = (method, path, body) =>
      httpCall(port, method, path, { body, headers: { authorization: `Bearer ${key}` } });

    const schemaIr = canonicalizeSchema(
      defineSchema({
        id: 'bench.customers',
        version: '1.0.0',
        tables: {
          customers: table('customers', {
            id: 'tbl_cust',
            primaryKey: ['fld_id'],
            fields: {
              id: t.text({ id: 'fld_id' }),
              name: t.text({ id: 'fld_name' }),
              noteRef: t.text({ id: 'fld_note' }).nullable(),
            },
          }),
        },
      }),
    );
    const notesIr = canonicalizeSchema(
      defineSchema({
        id: 'bench.notes',
        version: '1.0.0',
        tables: {
          notes: table('notes', {
            id: 'tbl_note',
            primaryKey: ['fld_nid'],
            fields: {
              id: t.text({ id: 'fld_nid' }),
              body: t.text({ id: 'fld_body' }),
            },
          }),
        },
      }),
    );

    expectOk(await admin('POST', '/_admin/databases', { alias: 'crm' }), 'db crm');
    expectOk(await admin('POST', '/_admin/databases', { alias: 'notes' }), 'db notes');
    expectOk(await admin('POST', '/_admin/schemas/publish', { definition: schemaIr }), 'pub cust');
    expectOk(await admin('POST', '/_admin/schemas/publish', { definition: notesIr }), 'pub notes');
    expectOk(
      await admin('POST', '/_admin/schemas/deploy', {
        database: 'crm',
        schemaId: 'bench.customers',
        version: '1.0.0',
      }),
      'deploy crm',
    );
    expectOk(
      await admin('POST', '/_admin/schemas/deploy', {
        database: 'notes',
        schemaId: 'bench.notes',
        version: '1.0.0',
      }),
      'deploy notes',
    );

    const ex = await admin('POST', '/_admin/exchange', {});
    const login = await httpCall(port, 'POST', '/auth/exchange', {
      headers: { origin },
      body: { code: ex.body.data.code },
    });
    expectOk(login, 'exchange');
    const cookie = String(login.headers['set-cookie']?.[0] ?? '').split(';')[0];
    const csrf = login.body.data.csrfToken;
    const sessionHeaders = { cookie, origin, 'x-csrf-token': csrf };
    const data = (body) =>
      httpCall(port, 'POST', '/api/data/query', { headers: sessionHeaders, body });

    const ROWS = 500;
    for (let i = 0; i < ROWS; i += 50) {
      const items = [];
      for (let j = i; j < Math.min(ROWS, i + 50); j++) {
        items.push(
          q.create('tbl_cust', {
            fld_id: lit.text(`c${String(j).padStart(4, '0')}`),
            fld_name: lit.text(`Customer ${j}`),
            fld_note: lit.text(`n${j % 50}`),
          }),
        );
      }
      expectOk(
        await data({ database: 'crm', schemaId: 'bench.customers', query: q.batch(items) }),
        `seed ${i}`,
      );
    }
    const noteItems = [];
    for (let i = 0; i < 50; i++) {
      noteItems.push(
        q.create('tbl_note', {
          fld_nid: lit.text(`n${i}`),
          fld_body: lit.text(`note ${i}`),
        }),
      );
    }
    expectOk(
      await data({ database: 'notes', schemaId: 'bench.notes', query: q.batch(noteItems) }),
      'seed notes',
    );

    {
      const t1 = performance.now();
      let cursor;
      let pages = 0;
      do {
        const query = q.findMany('tbl_cust', {
          orderBy: [{ field: 'fld_id', direction: 'asc' }],
          limit: 25,
          ...(cursor ? { cursor } : {}),
        });
        const res = await data({ database: 'crm', schemaId: 'bench.customers', query });
        expectOk(res, `page ${pages}`);
        cursor = res.body.data?.nextCursor;
        pages++;
      } while (cursor && pages < 30);
      results.pagination = performance.now() - t1;
      if (!assertBudget('pagination', results.pagination, THRESHOLDS_MS.pagination)) failed = true;
    }

    {
      const t1 = performance.now();
      const ids = Array.from({ length: 50 }, (_, i) => lit.text(`n${i}`));
      const res = await data({
        database: 'notes',
        schemaId: 'bench.notes',
        query: q.findMany('tbl_note', { filter: f.in('fld_nid', ids), limit: 100 }),
      });
      expectOk(res, 'cross-db batch');
      results.crossDbBatch = performance.now() - t1;
      if (!assertBudget('crossDbBatch', results.crossDbBatch, THRESHOLDS_MS.crossDbBatch))
        failed = true;
    }

    {
      const t1 = performance.now();
      const res = await data({
        database: 'crm',
        schemaId: 'bench.customers',
        consumerVersion: '1.0.0',
        query: q.findMany('tbl_cust', { limit: 50 }),
      });
      expectOk(res, 'adapter');
      results.adapterTranslation = performance.now() - t1;
      if (
        !assertBudget(
          'adapterTranslation',
          results.adapterTranslation,
          THRESHOLDS_MS.adapterTranslation,
        )
      )
        failed = true;
    }

    {
      const t1 = performance.now();
      await httpCall(port, 'GET', '/api/ui/views', { headers: sessionHeaders });
      await httpCall(port, 'POST', '/api/ui/mount', {
        headers: sessionHeaders,
        body: { viewId: 'missing', input: {} },
      });
      results.uiMountAction = performance.now() - t1;
      if (!assertBudget('uiMountAction', results.uiMountAction, THRESHOLDS_MS.uiMountAction))
        failed = true;
    }

    {
      const t1 = performance.now();
      for (let i = 0; i < 20; i++) await runner.events.tickOnce();
      results.queueThroughput = performance.now() - t1;
      if (!assertBudget('queueThroughput', results.queueThroughput, THRESHOLDS_MS.queueThroughput))
        failed = true;
    }

    process.stdout.write('\nJSON summary:\n');
    process.stdout.write(`${JSON.stringify({ results, thresholds: THRESHOLDS_MS }, null, 2)}\n`);
  } finally {
    await runner?.stop('bench-cleanup');
    rmSync(dir, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
