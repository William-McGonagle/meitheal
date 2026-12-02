/**
 * Phase 16.07 — end-to-end reference scenario against the real runner (HTTP + CLI).
 *
 * Flow: init → install CRM/Notes/Invoicing/Follow-up → grants → create customer →
 * add note → invoice → pay → approve workflow → restart → upgrade CRM to v2 →
 * verify Notes (pinned v1) still works → denied-access checks → uninstall notes →
 * verify records retained → workspace export/import round-trip (snapshot+artifacts)
 * and serve the same data from the imported workspace.
 *
 * Apps are built from `test/fixtures/*` with the real compiler (public SDK packages only).
 * Browser shell walkthrough is owned separately (not asserted here).
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callerScopeSchema, type CallerScope, type JsonValue } from '@meitheal/contracts';
import {
  createAppRegistry,
  listSchemaVersions,
  listSchemas,
  listUsers,
  openControlDb,
} from '@meitheal/adapter-sqlite';
import { adminKeyPath, initWorkspace, readLockFile, workspacePaths } from '@meitheal/adapter-local';
import { lit, q } from '@meitheal/query';
import { commands, runCli, startRunner, type RunningRunner } from '../src/index.js';
import { exportWorkspaceBundle, importWorkspaceBundle } from '../src/workspace/workspace-bundle.js';
import { createControllableClockFixture } from '../src/events/events-service.js';
import { httpCall, type Json } from './http-helpers.js';
import { buildFixtureArtifact, makeTmpDir, MONOREPO_ROOT } from './exec-helpers.js';
import { linkWorkspacePackages } from '../src/apps/app-scaffold.js';
import { apiHeaders, browserSession } from './ui-helpers.js';

const T = 240_000;
const INSTALL_FLAGS = ['--approve-all-requested-grants', '--approve-all-proposed-schemas'];
const FIXTURES = join(MONOREPO_ROOT, 'products/local-runner/test/fixtures');

const dirs: string[] = [];
const runners: RunningRunner[] = [];

let root = '';
let key = '';
let runner: RunningRunner;
let ownerId = '';
let scope: CallerScope;
let art!: {
  crm: string;
  notes: string;
  invoicing: string;
  followup: string;
  crmV2: string;
};
const clock = createControllableClockFixture(new Date('2030-06-01T00:00:00.000Z'));

afterAll(async () => {
  while (runners.length) {
    const r = runners.pop();
    if (r) await r.stop('e2e-cleanup').catch(() => undefined);
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}, T);

function cli(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  return runCli([...args, '--workspace', root, '--json'], commands, {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    cwd: () => root,
    env: {},
  }).then((code) => {
    const text = out.join('');
    let body: Json = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { code, body, text: text + err.join('') };
  });
}

async function admin(method: string, path: string, body?: unknown) {
  return httpCall(runner.port, method, path, {
    headers: { authorization: `Bearer ${key}` },
    ...(body !== undefined ? { body } : {}),
  });
}

async function buildFixture(name: string): Promise<string> {
  const src = join(FIXTURES, name);
  expect(existsSync(join(src, 'app.ts')), `missing fixture ${name}`).toBe(true);
  const d = makeTmpDir(`fx-${name}`);
  dirs.push(d);
  cpSync(src, d, { recursive: true });
  writeFileSync(join(d, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  linkWorkspacePackages(d, MONOREPO_ROOT);
  const built = await buildFixtureArtifact(d);
  return built.dir;
}

async function install(artifactDir: string) {
  const res = await cli(['app', 'install', artifactDir, ...INSTALL_FLAGS]);
  expect(res.code, res.text).toBe(0);
  return res;
}

async function invoke(contractId: string, input: JsonValue): Promise<JsonValue> {
  return runner.functions.invokeFunction({ caller: scope, contractId, input });
}

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitFor(
  pred: () => boolean | Promise<boolean>,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
) {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const intervalMs = opts.intervalMs ?? 100;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return;
    await sleep(intervalMs);
  }
  throw new Error('waitFor timed out');
}

beforeAll(async () => {
  root = makeTmpDir('e2e-ref-ws');
  dirs.push(root);
  initWorkspace(root, { name: 'e2e-reference' });
  const shell = join(root, '_shell');
  mkdirSync(shell, { recursive: true });
  writeFileSync(join(shell, 'index.html'), '<!doctype html><title>e2e</title>');

  runner = await startRunner({
    root,
    testMode: true,
    port: 0,
    shellDir: shell,
    shutdownGraceMs: 500,
    eventsTestHooks: { clock, autoStart: true },
    workflowsTestHooks: { clock, autoDrive: true },
  });
  runners.push(runner);
  key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();

  const { db } = openControlDb(workspacePaths(root).controlDb);
  try {
    const owner = listUsers(db).find((u) => u.roles.includes('owner'));
    if (!owner) throw new Error('no owner');
    ownerId = owner.id;
    scope = callerScopeSchema.parse({
      workspaceId: runner.workspace.file.workspaceId,
      environmentId: runner.workspace.file.environmentId,
      actor: { kind: 'user', id: owner.id },
      depth: 0,
    });
  } finally {
    db.close();
  }

  expect((await admin('POST', '/_admin/databases', { alias: 'crm' })).status).toBe(201);
  expect((await admin('POST', '/_admin/databases', { alias: 'finance' })).status).toBe(201);

  art = {
    crm: await buildFixture('crm'),
    notes: await buildFixture('notes'),
    invoicing: await buildFixture('invoicing'),
    followup: await buildFixture('followup-workflow'),
    crmV2: await buildFixture('crm-v2'),
  };

  // Workflow IR must be present in the follow-up artifact (Phase 12 gap fix).
  expect(
    existsSync(join(art.followup, 'contracts', 'workflows', 'crm.invoice-followup@1.0.0.json')),
  ).toBe(true);

  await install(art.crm);
  await install(art.notes);
  await install(art.invoicing);
  await install(art.followup);

  // Sync should have registered the installed workflow without admin register.
  const defs = runner.workflows.listDefinitions().filter((d) => d.id === 'crm.invoice-followup');
  expect(defs.length).toBeGreaterThanOrEqual(1);
}, T);

describe('Phase 16 reference E2E', () => {
  it(
    'creates customer, note, invoice; payment starts workflow; approval + notify; restart; CRM v2; Notes v1; deny; uninstall',
    async () => {
      const customerId = '00000000-0000-4000-8000-00000000e201';
      const invoiceId = '00000000-0000-4000-8000-00000000e301';
      const noteId = '00000000-0000-4000-8000-00000000e401';

      const created = (await invoke('crm.customers.create', {
        id: customerId,
        name: 'E2E Customer Co',
        active: true,
        ownerId,
        email: 'e2e@example.test',
      })) as { id: string; name: string };
      expect(created.id).toBe(customerId);
      expect(created.name).toBe('E2E Customer Co');

      const note = (await invoke('crm.notes.create', {
        id: noteId,
        customerId,
        body: 'First contact note',
        authorId: ownerId,
      })) as { id: string };
      expect(note.id).toBe(noteId);

      const inv = (await invoke('finance.invoices.create', {
        id: invoiceId,
        customerId,
        amountCents: 9900,
      })) as { id: string; status: string };
      expect(inv.id).toBe(invoiceId);
      expect(inv.status).toBe('open');

      const paid = (await invoke('finance.invoices.mark-paid', { invoiceId })) as {
        status: string;
        eventId: string;
      };
      expect(paid.status).toBe('paid');
      expect(paid.eventId.length).toBeGreaterThan(0);
      await runner.events.flushWorkflowFanIn();

      // Event fan-in should start the installed follow-up workflow.
      await waitFor(() => {
        const runs = runner.workflows.listRuns({ workflowId: 'crm.invoice-followup', limit: 20 });
        return runs.some(
          (r) => r.status === 'waiting' || r.status === 'succeeded' || r.status === 'failed',
        );
      });
      const afterPay = runner.workflows.listRuns({ workflowId: 'crm.invoice-followup', limit: 20 });
      expect(
        afterPay.some((r) => r.status === 'waiting' || r.status === 'succeeded'),
        JSON.stringify(
          afterPay.map((r) => ({
            id: r.id,
            status: r.status,
            err: r.errorJson,
            state: r.stateJson?.slice(0, 800),
          })),
        ),
      ).toBe(true);

      const waiting = runner.workflows.listRuns({ workflowId: 'crm.invoice-followup', limit: 20 });
      const run = waiting.find((r) => r.status === 'waiting') ?? waiting[0]!;
      expect(run).toBeTruthy();

      const approvals = runner.workflows.listApprovals({ status: 'pending' });
      const approval = approvals.find((a) => a.runId === run.id);
      expect(approval, 'expected pending approval for follow-up').toBeTruthy();

      const decided = await runner.workflows.decideApproval({
        approvalId: approval!.id,
        decision: 'approved',
        actorUserId: ownerId,
      });
      expect(['succeeded', 'running', 'waiting']).toContain(decided.status);

      await waitFor(() => {
        const r = runner.workflows.getRun(run.id);
        return r?.status === 'succeeded';
      });

      // Notes created by the workflow step should exist.
      const listed = (await invoke('crm.notes.list', { customerId })) as {
        rows: Array<{ body: string }>;
      };
      expect(listed.rows.some((n) => n.body.includes('Follow-up'))).toBe(true);

      // Restart runner — workflow defs + completed run survive.
      await runner.stop('e2e-restart');
      runners.pop();
      runner = await startRunner({
        root,
        testMode: true,
        port: 0,
        shellDir: join(root, '_shell'),
        shutdownGraceMs: 500,
        eventsTestHooks: { clock, autoStart: true },
        workflowsTestHooks: { clock, autoDrive: true },
      });
      runners.push(runner);
      key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();

      expect(runner.workflows.listDefinitions().some((d) => d.id === 'crm.invoice-followup')).toBe(
        true,
      );
      expect(runner.workflows.getRun(run.id)?.status).toBe('succeeded');

      // --- Schema v2 upgrade path (16.05) ---
      const mappingsFile = join(root, 'mig-mappings.json');
      writeFileSync(
        mappingsFile,
        JSON.stringify([
          {
            tableId: 'tbl_customer',
            columns: [
              {
                targetFieldId: 'fld_status',
                from: {
                  map: 'fld_active',
                  cases: [
                    { from: true, to: 'active' },
                    { from: false, to: 'inactive' },
                  ],
                  default: 'inactive',
                },
              },
            ],
          },
        ]),
      );

      // Publish v2 schema from the CRM v2 artifact, migrate, register adapter, upgrade app.
      const schemaIr = JSON.parse(
        readFileSync(join(art.crmV2, 'contracts', 'schemas', 'crm.customers@2.0.0.json'), 'utf8'),
      );
      expect(
        (await admin('POST', '/_admin/schemas/publish', { definition: schemaIr })).status,
      ).toBe(201);

      const mig = await cli([
        'migration',
        'run',
        'crm.customers@2.0.0',
        '--database',
        'crm',
        '--mappings',
        mappingsFile,
      ]);
      expect(mig.code, mig.text).toBe(0);

      const adapter = await admin('POST', '/_admin/adapters', {
        schemaId: 'crm.customers',
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        mappings: {
          fields: [
            {
              consumerTableId: 'tbl_customer',
              consumerFieldId: 'fld_active',
              mapping: {
                kind: 'map',
                physicalFieldId: 'fld_status',
                cases: [
                  {
                    from: { type: 'text', value: 'active' },
                    to: { type: 'boolean', value: true },
                  },
                  {
                    from: { type: 'text', value: 'inactive' },
                    to: { type: 'boolean', value: false },
                  },
                ],
                default: { type: 'boolean', value: false },
              },
            },
          ],
        },
      });
      expect(adapter.status, JSON.stringify(adapter.body)).toBe(201);

      const up = await cli(['app', 'upgrade', 'crm', art.crmV2, ...INSTALL_FLAGS]);
      expect(up.code, up.text).toBe(0);

      // Set industry via v2 (new field).
      const v2get = (await invoke('crm.customers.get', { id: customerId })) as {
        companyName?: string;
        industry?: string | null;
        status?: string;
      };
      expect(v2get.companyName ?? '').toContain('E2E');
      // Patch industry on the e2e customer through the data gateway (v2 physical).
      const session = await browserSession(runner.port, key, ownerId);
      const hdrs = apiHeaders(session);
      const patch = await httpCall(runner.port, 'POST', '/api/data/query', {
        headers: hdrs,
        body: {
          database: 'crm',
          schemaId: 'crm.customers',
          query: q.update('tbl_customer', lit.uuid(customerId), {
            fld_industry: lit.text('robotics'),
          }),
        },
      });
      expect(patch.status, JSON.stringify(patch.body)).toBe(200);

      // Old Notes app still works (pinned to customers ^1 / profile ^1).
      const note2Id = '00000000-0000-4000-8000-00000000e402';
      const note2 = (await invoke('crm.notes.create', {
        id: note2Id,
        customerId,
        body: 'Note after CRM v2 upgrade',
        authorId: ownerId,
      })) as { id: string };
      expect(note2.id).toBe(note2Id);

      // Old-client-shaped update via consumerVersion must preserve industry.
      const v1Update = await httpCall(runner.port, 'POST', '/api/data/query', {
        headers: hdrs,
        body: {
          database: 'crm',
          schemaId: 'crm.customers',
          consumerVersion: '1.0.0',
          query: q.update('tbl_customer', lit.uuid(customerId), {
            fld_name: lit.text('E2E Customer Co Renamed'),
            // omit fld_active → status untouched; never touches industry
          }),
        },
      });
      expect(v1Update.status, JSON.stringify(v1Update.body)).toBe(200);

      const v2After = await httpCall(runner.port, 'POST', '/api/data/query', {
        headers: hdrs,
        body: {
          database: 'crm',
          schemaId: 'crm.customers',
          query: q.findById('tbl_customer', lit.uuid(customerId)),
        },
      });
      expect(v2After.status).toBe(200);
      const row = v2After.body.data.result.row as Record<string, unknown>;
      expect(String(row['fld_industry'] ?? '')).toBe('robotics');
      expect(String(row['fld_name'] ?? '')).toContain('Renamed');

      // Denied-access: viewer without row grant cannot read customers.
      const viewer = await admin('POST', '/_admin/users', {
        displayName: 'Casey Viewer',
        role: 'viewer',
      });
      expect(viewer.status).toBe(201);
      const viewerId = viewer.body.data.user.id as string;
      const viewerSession = await browserSession(runner.port, key, viewerId);
      const denied = await httpCall(runner.port, 'POST', '/api/data/query', {
        headers: apiHeaders(viewerSession),
        body: {
          database: 'crm',
          schemaId: 'crm.customers',
          query: q.findMany('tbl_customer', {}),
        },
      });
      expect(denied.status).toBe(403);

      // Composition still includes Notes sidebar + Invoicing tab (guest catalog preview).
      const preview = await admin('POST', '/_admin/interfaces/preview', {
        interfaceId: 'crm.customer.profile',
        context: { customerId },
      });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body.data?.mode).toBe('react-guest');
      const previewJson = JSON.stringify(preview.body.data ?? {});
      expect(previewJson).toContain('sidebar');
      expect(previewJson).toContain('customer-notes');
      expect(previewJson).toContain('tabs');
      expect(previewJson).toContain('invoicing');

      // Uninstall notes — CRM + finance data retained; notes table data retained in crm DB.
      const notesBefore = (await invoke('crm.notes.list', { customerId })) as {
        rows: unknown[];
      };
      expect(notesBefore.rows.length).toBeGreaterThan(0);

      const un = await cli(['app', 'uninstall', 'customer-notes']);
      expect(un.code, un.text).toBe(0);

      const customersStill = await httpCall(runner.port, 'POST', '/api/data/query', {
        headers: hdrs,
        body: {
          database: 'crm',
          schemaId: 'crm.customers',
          query: q.findById('tbl_customer', lit.uuid(customerId)),
        },
      });
      expect(customersStill.status).toBe(200);

      const notesRetained = await httpCall(runner.port, 'POST', '/api/data/query', {
        headers: hdrs,
        body: {
          database: 'crm',
          schemaId: 'crm.notes',
          query: q.findMany('tbl_note', {}),
        },
      });
      expect(notesRetained.status, JSON.stringify(notesRetained.body)).toBe(200);
      expect((notesRetained.body.data.result.rows as unknown[]).length).toBeGreaterThan(0);

      // Notes contributions gone from composition.
      const preview2 = await admin('POST', '/_admin/interfaces/preview', {
        interfaceId: 'crm.customer.profile',
        context: { customerId },
      });
      expect(preview2.status).toBe(200);
      const tree2 = JSON.stringify(preview2.body.data ?? {});
      expect(tree2).not.toContain('customer-notes');
      expect(tree2).toContain('invoicing');

      // --- Workspace export → import round-trip (Phase 14 + 16.07 automated portion) ---
      // Stop so snapshot backup can open control/logical DBs without the in-process runner.
      await runner.stop('e2e-export');
      runners.pop();

      const bundleDir = join(root, 'e2e-export.bundle');
      const exported = await exportWorkspaceBundle({
        workspaceRoot: root,
        destDir: bundleDir,
        dataMode: 'snapshot',
        includeArtifacts: true,
      });
      expect(exported.manifest.kind).toBe('platform.workspace-bundle');
      expect(exported.manifest.dataMode).toBe('snapshot');
      expect(exported.manifest.includeArtifacts).toBe(true);
      expect(exported.manifest.logicalIds.schemas.some((s) => s.id === 'crm.customers')).toBe(true);
      expect(exported.manifest.logicalIds.schemas.some((s) => s.id === 'crm.notes')).toBe(true);
      expect(exported.manifest.logicalIds.schemas.some((s) => s.id === 'finance.invoices')).toBe(
        true,
      );
      expect(
        exported.manifest.logicalIds.apps.some((a) => a.appId === 'crm' && a.version === '2.0.0'),
      ).toBe(true);
      expect(exported.manifest.logicalIds.apps.some((a) => a.appId === 'customer-notes')).toBe(
        false,
      );
      expect(exported.manifest.logicalIds.apps.some((a) => a.appId === 'invoicing')).toBe(true);

      const importRoot = makeTmpDir('e2e-ref-import');
      dirs.push(importRoot);
      const imported = await importWorkspaceBundle({
        bundleDir,
        directory: importRoot,
        trustArtifacts: true,
      });
      expect(imported.ok, JSON.stringify(imported.issues)).toBe(true);
      expect(imported.workspaceId).toBe(exported.manifest.sourceWorkspaceId);

      // Control plane + pins on the imported workspace (no runner yet).
      const importedPaths = workspacePaths(importRoot);
      const opened = openControlDb(importedPaths.controlDb);
      try {
        const schemaIds = listSchemas(opened.db);
        expect(schemaIds).toEqual(
          expect.arrayContaining(['crm.customers', 'crm.notes', 'finance.invoices']),
        );
        const customerVersions = listSchemaVersions(opened.db, 'crm.customers').map(
          (v) => v.version,
        );
        expect(customerVersions).toEqual(expect.arrayContaining(['1.0.0', '2.0.0']));
        const registry = createAppRegistry(opened.db);
        const active = registry.getActiveRelease();
        expect(active).toBeTruthy();
        const activeApps = new Map((active?.apps ?? []).map((a) => [a.appId, a.version]));
        expect(activeApps.get('crm')).toBe('2.0.0');
        expect(activeApps.get('invoicing')).toBe('1.0.0');
        expect(activeApps.has('customer-notes')).toBe(false);
      } finally {
        opened.db.close();
      }
      // Lock file is rewritten from export pins when missing after snapshot restore.
      const lock = readLockFile(importRoot);
      expect(lock.formatVersion).toBe(1);
      // Release snapshot in control DB is the authoritative install pin set (above).

      // Runner on the imported workspace must serve the same records.
      const importShell = join(importRoot, '_shell');
      mkdirSync(importShell, { recursive: true });
      writeFileSync(join(importShell, 'index.html'), '<!doctype html><title>e2e-import</title>');
      runner = await startRunner({
        root: importRoot,
        testMode: true,
        port: 0,
        shellDir: importShell,
        shutdownGraceMs: 500,
        eventsTestHooks: { clock, autoStart: true },
        workflowsTestHooks: { clock, autoDrive: true },
      });
      runners.push(runner);
      key = readFileSync(adminKeyPath(importedPaths), 'utf8').trim();
      root = importRoot;

      const { db: importUsersDb } = openControlDb(importedPaths.controlDb);
      try {
        const owner = listUsers(importUsersDb).find((u) => u.roles.includes('owner'));
        if (!owner) throw new Error('imported workspace missing owner');
        ownerId = owner.id;
        scope = callerScopeSchema.parse({
          workspaceId: runner.workspace.file.workspaceId,
          environmentId: runner.workspace.file.environmentId,
          actor: { kind: 'user', id: owner.id },
          depth: 0,
        });
      } finally {
        importUsersDb.close();
      }

      const importSession = await browserSession(runner.port, key, ownerId);
      const importHdrs = apiHeaders(importSession);
      const importedCustomer = await httpCall(runner.port, 'POST', '/api/data/query', {
        headers: importHdrs,
        body: {
          database: 'crm',
          schemaId: 'crm.customers',
          query: q.findById('tbl_customer', lit.uuid(customerId)),
        },
      });
      expect(importedCustomer.status, JSON.stringify(importedCustomer.body)).toBe(200);
      const importedRow = importedCustomer.body.data.result.row as Record<string, unknown>;
      expect(String(importedRow['fld_name'] ?? '')).toContain('Renamed');
      expect(String(importedRow['fld_industry'] ?? '')).toBe('robotics');

      const importedNotes = await httpCall(runner.port, 'POST', '/api/data/query', {
        headers: importHdrs,
        body: {
          database: 'crm',
          schemaId: 'crm.notes',
          query: q.findMany('tbl_note', {}),
        },
      });
      expect(importedNotes.status).toBe(200);
      expect((importedNotes.body.data.result.rows as unknown[]).length).toBeGreaterThan(0);

      const importedInvoice = await httpCall(runner.port, 'POST', '/api/data/query', {
        headers: importHdrs,
        body: {
          database: 'finance',
          schemaId: 'finance.invoices',
          query: q.findById('tbl_invoice', lit.uuid(invoiceId)),
        },
      });
      expect(importedInvoice.status, JSON.stringify(importedInvoice.body)).toBe(200);
      const invRow = importedInvoice.body.data.result.row as Record<string, unknown>;
      expect(String(invRow['fld_status'] ?? invRow['status'] ?? '')).toMatch(/paid/i);

      const importPreview = await admin('POST', '/_admin/interfaces/preview', {
        interfaceId: 'crm.customer.profile',
        context: { customerId },
      });
      expect(importPreview.status).toBe(200);
      expect(importPreview.body.data?.mode).toBe('react-guest');
      const importTree = JSON.stringify(importPreview.body.data ?? {});
      expect(importTree).toContain('invoicing');
      expect(importTree).not.toContain('customer-notes');
    },
    T,
  );
});
