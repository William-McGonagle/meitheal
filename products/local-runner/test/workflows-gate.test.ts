/**
 * Phase 12.06–12.09 gate: durable workflows with TestClock, approval, crash/restart,
 * duplicate dedupe, and denial. Real runner + real SQLite control DB; portable advance() only.
 */
import { rmSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { listUsers, openControlDb } from '@meitheal/adapter-sqlite';
import { initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { canonicalizeWorkflow, defineWorkflow, expr } from '@meitheal/workflows';
import { startRunner, type RunningRunner } from '../src/index.js';
import { createControllableClockFixture } from '../src/events/events-service.js';
import { adminCall } from '../src/runtime/admin-client.js';
import { makeTmpDir } from './exec-helpers.js';

const dirs: string[] = [];
const runners: RunningRunner[] = [];

afterEach(async () => {
  while (runners.length) {
    const r = runners.pop();
    if (r) await r.stop().catch(() => undefined);
  }
});

afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const T0 = Date.parse('2030-06-01T00:00:00.000Z');

function paidFollowupIr() {
  const def = defineWorkflow({
    id: 'crm.invoice-followup',
    version: '1.0.0',
    triggers: [
      {
        kind: 'event',
        eventContractId: 'invoice.paid',
        versionRange: '^1.0.0',
      },
      { kind: 'manual' },
    ],
    entry: 'set_flag',
    steps: {
      set_flag: {
        kind: 'setVariable',
        variable: 'seen',
        value: expr.lit(true),
        next: 'ask',
      },
      ask: {
        kind: 'approve',
        message: expr.lit('Approve follow-up?'),
        next: 'done',
        onDeny: { action: 'goto', stepId: 'denied' },
      },
      done: { kind: 'succeed', output: expr.object({ status: expr.lit('ok') }) },
      denied: { kind: 'succeed', output: expr.object({ status: expr.lit('denied') }) },
    },
  });
  return canonicalizeWorkflow(def);
}

function ownerId(root: string): string {
  const { db } = openControlDb(workspacePaths(root).controlDb);
  try {
    const owner = listUsers(db).find((u) => u.roles.includes('owner'));
    if (!owner) throw new Error('no owner');
    return owner.id;
  } finally {
    db.close();
  }
}

describe('Phase 12.06–12.09 workflows gate', () => {
  it('registers IR, starts run, waits for approval, survives restart, resumes once; duplicate dedupe; denial', async () => {
    const root = makeTmpDir('wf-gate-');
    dirs.push(root);
    initWorkspace(root, { name: 'wf-gate' });
    const paths = workspacePaths(root);
    const clock = createControllableClockFixture(new Date(T0));

    const runner = await startRunner({
      root,
      testMode: true,
      port: 0,
      eventsTestHooks: { clock, autoStart: false },
      workflowsTestHooks: { clock, autoDrive: true },
    });
    runners.push(runner);

    const caps = await adminCall<{
      capabilities: Array<{ id: string; status: string }>;
    }>(paths, runner.workspace.file.workspaceId, 'GET', '/_admin/capabilities');
    expect(caps.capabilities.find((c) => c.id === 'workflows')?.status).toBe('available');

    const ir = paidFollowupIr();
    const registered = runner.workflows.registerDefinition({
      installationId: 'inst_crm_fixture',
      appId: 'crm',
      ir,
    });
    expect(registered.workflowId).toBe('crm.invoice-followup');

    const actorUserId = ownerId(root);

    const started = await runner.workflows.start({
      workflowId: registered.workflowId,
      version: registered.version,
      installationId: 'inst_crm_fixture',
      appId: 'crm',
      actorUserId,
      input: { invoiceId: 'inv_1' },
      dedupeKey: 'paid:inv_1',
    });
    expect(started.status).toBe('waiting');

    const approvals = runner.workflows.listApprovals({ status: 'pending' });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.runId).toBe(started.runId);

    // Duplicate start with same dedupe key → same run (no second logical start).
    const dup = await runner.workflows.start({
      workflowId: registered.workflowId,
      version: registered.version,
      installationId: 'inst_crm_fixture',
      appId: 'crm',
      actorUserId,
      input: { invoiceId: 'inv_1' },
      dedupeKey: 'paid:inv_1',
    });
    expect(dup.runId).toBe(started.runId);

    // Crash/restart while waiting for approval — durable state in SQLite.
    await runner.stop();
    runners.pop();
    const clock2 = createControllableClockFixture(new Date(T0 + 5_000));
    const runner2 = await startRunner({
      root,
      testMode: true,
      port: 0,
      eventsTestHooks: { clock: clock2, autoStart: false },
      workflowsTestHooks: { clock: clock2, autoDrive: true },
    });
    runners.push(runner2);

    const runBefore = runner2.workflows.getRun(started.runId);
    expect(runBefore?.status).toBe('waiting');
    expect(runner2.workflows.listApprovals({ status: 'pending' })).toHaveLength(1);

    const decided = await runner2.workflows.decideApproval({
      approvalId: approvals[0]!.id,
      decision: 'approved',
      actorUserId,
    });
    expect(decided.runId).toBe(started.runId);
    expect(decided.status).toBe('succeeded');

    // Approval denial → onDeny goto alternate terminal.
    const deniedStart = await runner2.workflows.start({
      workflowId: registered.workflowId,
      version: registered.version,
      installationId: 'inst_crm_fixture',
      appId: 'crm',
      actorUserId,
      input: { invoiceId: 'inv_2' },
      dedupeKey: 'paid:inv_2',
    });
    const pending = runner2.workflows.listApprovals({ status: 'pending' });
    const denial = pending.find((a) => a.runId === deniedStart.runId);
    expect(denial).toBeTruthy();
    const denied = await runner2.workflows.decideApproval({
      approvalId: denial!.id,
      decision: 'denied',
      actorUserId,
    });
    expect(denied.status).toBe('succeeded');
    const deniedRun = runner2.workflows.getRun(denied.runId);
    const state = JSON.parse(deniedRun!.stateJson) as { result?: { status?: string } };
    expect(state.result?.status).toBe('denied');

    // CLI-facing admin list still works after restart.
    const listed = await adminCall<{ runs: Array<{ id: string; status: string }> }>(
      paths,
      runner2.workspace.file.workspaceId,
      'GET',
      '/_admin/workflows/runs',
    );
    expect(listed.runs.some((r) => r.id === started.runId && r.status === 'succeeded')).toBe(true);
  }, 60_000);

  it('registers workflow IR from an installed app artifact and fans in invoice.paid events', async () => {
    const {
      writeAppProject,
      buildFixtureArtifact,
      makeTmpDir: tmp,
    } = await import('./exec-helpers.js');
    const { commands, runCli } = await import('../src/index.js');
    const { readFileSync } = await import('node:fs');
    const { adminKeyPath } = await import('@meitheal/adapter-local');

    const root = tmp('wf-install-fanin-');
    dirs.push(root);
    initWorkspace(root, { name: 'wf-fanin' });

    const producerDir = tmp('wf-prod-');
    dirs.push(producerDir);
    writeAppProject(producerDir, {
      'app.ts': `import { z } from 'zod';
import { defineApp, defineFunction, defineEvent } from '@meitheal/manifest';
const paid = defineEvent({
  id: 'invoice.paid',
  version: '1.0.0',
  payload: z.object({ invoiceId: z.string(), customerId: z.string(), amountCents: z.number(), paidAt: z.string() }),
});
const emitPaid = defineFunction({
  id: 'invoice.emit-paid',
  version: '1.0.0',
  input: z.object({ invoiceId: z.string(), customerId: z.string() }),
  output: z.object({ eventId: z.string() }),
  access: { grants: [] },
  requires: [{ id: 'events' }],
  handler: async () => ({ eventId: '' }),
});
export const app = defineApp({
  id: 'app-invoice',
  name: 'Invoice',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'events' }, { id: 'log' }],
  events: [paid],
  functions: [emitPaid],
  grants: [{ resource: 'function/invoice.emit-paid', operations: ['invoke'] }],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
      'backend.ts': `export const handlers = {
  'invoice.emit-paid': async (ctx, input) => {
    const paidAt = new Date().toISOString();
    const result = await ctx.events.emit('invoice.paid', {
      invoiceId: input.invoiceId,
      customerId: input.customerId,
      amountCents: 1,
      paidAt,
    });
    return { eventId: result.eventId };
  },
};
`,
    });

    const wfDir = tmp('wf-app-');
    dirs.push(wfDir);
    writeAppProject(wfDir, {
      'app.ts': `import { defineApp, defineWorkflowRef } from '@meitheal/manifest';
import { defineWorkflow, expr } from '@meitheal/workflows';
const followUp = defineWorkflow({
  id: 'crm.invoice-followup',
  version: '1.0.0',
  triggers: [{ kind: 'event', eventContractId: 'invoice.paid', versionRange: '^1.0.0' }, { kind: 'manual' }],
  entry: 'ask',
  steps: {
    ask: {
      kind: 'approve',
      message: expr.lit('Approve?'),
      next: 'done',
      onDeny: { action: 'goto', stepId: 'denied' },
    },
    done: { kind: 'succeed', output: expr.object({ status: expr.lit('ok') }) },
    denied: { kind: 'succeed', output: expr.object({ status: expr.lit('denied') }) },
  },
});
export const app = defineApp({
  id: 'followup-workflow',
  name: 'Follow-up',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'workflows' }, { id: 'log' }],
  workflows: [defineWorkflowRef(followUp)],
  dependencies: { events: [{ id: 'invoice.paid', range: '^1.0.0' }] },
  grants: [],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
      'backend.ts': `export const handlers = {};
`,
    });

    // writeAppProject doesn't include @meitheal/workflows by default — add it.
    const { readFileSync: rf, writeFileSync: wf } = await import('node:fs');
    const { join } = await import('node:path');
    const pkg = JSON.parse(rf(join(wfDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    pkg.dependencies['@meitheal/workflows'] = 'workspace:*';
    wf(join(wfDir, 'package.json'), JSON.stringify(pkg, null, 2));
    const { linkWorkspacePackages } = await import('../src/apps/app-scaffold.js');
    const { MONOREPO_ROOT } = await import('./exec-helpers.js');
    linkWorkspacePackages(wfDir, MONOREPO_ROOT);

    const prodArt = await buildFixtureArtifact(producerDir);
    const wfArt = await buildFixtureArtifact(wfDir);
    expect(
      rf(join(wfArt.dir, 'contracts', 'workflows', 'crm.invoice-followup@1.0.0.json'), 'utf8')
        .length,
    ).toBeGreaterThan(10);

    const clock = createControllableClockFixture(new Date(T0));
    const runner = await startRunner({
      root,
      testMode: true,
      port: 0,
      eventsTestHooks: { clock, autoStart: true },
      workflowsTestHooks: { clock, autoDrive: true },
    });
    runners.push(runner);

    const flags = ['--approve-all-requested-grants', '--approve-all-proposed-schemas'];
    const runInstall = async (dir: string) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(
        ['app', 'install', dir, ...flags, '--workspace', root, '--json'],
        commands,
        {
          stdout: (s) => out.push(s),
          stderr: (s) => err.push(s),
          cwd: () => root,
          env: {},
        },
      );
      expect(code, out.join('') + err.join('')).toBe(0);
    };
    await runInstall(prodArt.dir);
    await runInstall(wfArt.dir);

    expect(runner.workflows.listDefinitions().some((d) => d.id === 'crm.invoice-followup')).toBe(
      true,
    );

    const key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
    const { httpCall } = await import('./http-helpers.js');
    // Invoke emit via admin function invoke isn't exposed; use runner.functions with owner scope.
    const { listUsers, openControlDb } = await import('@meitheal/adapter-sqlite');
    const { callerScopeSchema } = await import('@meitheal/contracts');
    const { db } = openControlDb(workspacePaths(root).controlDb);
    const owner = listUsers(db).find((u) => u.roles.includes('owner'))!;
    db.close();
    const scope = callerScopeSchema.parse({
      workspaceId: runner.workspace.file.workspaceId,
      environmentId: runner.workspace.file.environmentId,
      actor: { kind: 'user', id: owner.id },
      depth: 0,
    });
    await runner.functions.invokeFunction({
      caller: scope,
      contractId: 'invoice.emit-paid',
      input: { invoiceId: 'inv_fan', customerId: 'cust_fan' },
    });

    // Allow async workflow fan-in to settle.
    const deadline = Date.now() + 10_000;
    let found = false;
    while (Date.now() < deadline) {
      const runs = runner.workflows.listRuns({ workflowId: 'crm.invoice-followup', limit: 10 });
      if (runs.some((r) => r.triggerKind === 'event' || r.status === 'waiting')) {
        found = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(found).toBe(true);
    void key;
    void httpCall;
  }, 120_000);
});
