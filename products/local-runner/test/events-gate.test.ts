/**
 * Phase 12.01–12.05 gate: REAL runner + real compiler artifacts + real app children + real SQLite.
 *
 * Time is controlled through `startRunner({ testMode: true, eventsTestHooks })` (injected clock/random,
 * manual ticking); everything else — control DB, business DBs, outbox relay, leases, idempotency,
 * child processes, admin HTTP channel — is the production code path.
 */
import { readFileSync, rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { callerScopeSchema, type CallerScope, type JsonValue } from '@meitheal/contracts';
import {
  BusinessDatabaseManager,
  createAppRegistry,
  createLogicalDatabase,
  openControlDb,
  scheduleFireId,
} from '@meitheal/adapter-sqlite';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';
import {
  MAX_EVENT_CHAIN_DEPTH,
  MAX_FANOUT_PER_EVENT,
  assertFanOutBound,
  createControllableClockFixture,
  type ControllableClockFixture,
} from '../src/events/events-service.js';
import { SequenceRandomFixture } from '../src/events/events-backoff.js';
import { adminCall } from '../src/runtime/admin-client.js';
import { commands } from '../src/cli/commands.js';
import {
  buildFixtureArtifact,
  makeTmpDir,
  placeArtifact,
  writeAppProject,
} from './exec-helpers.js';
import { activateAppWithEvents } from './events-helpers.js';
import { httpCall, type Json } from './http-helpers.js';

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

const T0 = Date.parse('2030-01-01T00:00:00.000Z');

const PRODUCER = {
  'app.ts': `import { z } from 'zod';
import { defineApp, defineFunction, defineEvent } from '@meitheal/manifest';

const paid = defineEvent({
  id: 'invoice.paid',
  version: '1.0.0',
  payload: z.object({ invoiceId: z.string(), amount: z.number() }),
});

const emitPaid = defineFunction({
  id: 'invoice.emit-paid',
  version: '1.0.0',
  input: z.object({
    invoiceId: z.string(),
    amount: z.number(),
    partition: z.string().optional(),
    correlationId: z.string().optional(),
    causationId: z.string().optional(),
  }),
  output: z.object({ eventId: z.string() }),
  access: { grants: [] },
  requires: [{ id: 'events' }, { id: 'log' }],
  handler: async () => ({ eventId: 'x' }),
});

const emitBad = defineFunction({
  id: 'invoice.emit-bad',
  version: '1.0.0',
  input: z.object({}),
  output: z.object({ code: z.string() }),
  access: { grants: [] },
  requires: [{ id: 'events' }],
  handler: async () => ({ code: 'x' }),
});

const emitUndeclared = defineFunction({
  id: 'invoice.emit-undeclared',
  version: '1.0.0',
  input: z.object({}),
  output: z.object({ code: z.string() }),
  access: { grants: [] },
  requires: [{ id: 'events' }],
  handler: async () => ({ code: 'x' }),
});

export const app = defineApp({
  id: 'app-invoice',
  name: 'Invoice',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'events' }, { id: 'log' }],
  events: [paid],
  functions: [emitPaid, emitBad, emitUndeclared],
  grants: [
    { resource: 'function/invoice.emit-paid', operations: ['invoke'] },
    { resource: 'function/invoice.emit-bad', operations: ['invoke'] },
    { resource: 'function/invoice.emit-undeclared', operations: ['invoke'] },
  ],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
  'backend.ts': `export const handlers = {
  'invoice.emit-paid': async (ctx, input) => {
    const opts = { partitionKey: input.partition ?? input.invoiceId };
    if (input.correlationId) opts.correlationId = input.correlationId;
    if (input.causationId) opts.causationId = input.causationId;
    const result = await ctx.events.emit(
      'invoice.paid',
      { invoiceId: input.invoiceId, amount: input.amount },
      opts,
    );
    return { eventId: result.eventId };
  },
  'invoice.emit-bad': async (ctx) => {
    try {
      await ctx.events.emit('invoice.paid', { invoiceId: 123 });
      return { code: 'none' };
    } catch (e) {
      return { code: String((e && e.code) || e) };
    }
  },
  'invoice.emit-undeclared': async (ctx) => {
    try {
      await ctx.events.emit('invoice.unknown', {});
      return { code: 'none' };
    } catch (e) {
      return { code: String((e && e.code) || e) };
    }
  },
};
`,
};

const CONSUMER = {
  'app.ts': `import { z } from 'zod';
import { defineApp, defineFunction, defineEvent } from '@meitheal/manifest';

const echo = defineEvent({
  id: 'crm.echo',
  version: '1.0.0',
  payload: z.object({ n: z.number() }),
});

const envelope = (payload) =>
  z.object({
    id: z.string(),
    type: z.string(),
    version: z.string(),
    payload,
    partitionKey: z.string().optional(),
    correlationId: z.string().optional(),
    causationId: z.string().optional(),
  });

const onPaid = defineFunction({
  id: 'on.invoice.paid',
  version: '1.0.0',
  input: envelope(z.object({ invoiceId: z.string(), amount: z.number() })),
  output: z.object({ ok: z.boolean(), invoiceId: z.string() }),
  access: { grants: [] },
  requires: [{ id: 'log' }],
  handler: async () => ({ ok: true, invoiceId: 'x' }),
});

const onEcho = defineFunction({
  id: 'on.crm.echo',
  version: '1.0.0',
  input: envelope(z.object({ n: z.number() })),
  output: z.object({ ok: z.boolean() }),
  access: { grants: [] },
  requires: [{ id: 'events' }],
  handler: async () => ({ ok: true }),
});

const work = defineFunction({
  id: 'crm.work',
  version: '1.0.0',
  input: z.object({
    n: z.number().optional(),
    mode: z.string().optional(),
    ms: z.number().optional(),
    scheduleId: z.string().optional(),
    fireId: z.string().optional(),
    scheduledAt: z.string().optional(),
  }),
  output: z.object({ ok: z.boolean() }),
  access: { grants: [] },
  requires: [{ id: 'log' }],
  handler: async () => ({ ok: true }),
});

const enqueue = defineFunction({
  id: 'crm.enqueue',
  version: '1.0.0',
  input: z.object({
    n: z.number(),
    mode: z.string().optional(),
    ms: z.number().optional(),
    delayMs: z.number().optional(),
    maxAttempts: z.number().optional(),
    dedupeKey: z.string().optional(),
  }),
  output: z.object({ jobId: z.string() }),
  access: { grants: [] },
  requires: [{ id: 'events' }, { id: 'log' }],
  handler: async () => ({ jobId: 'x' }),
});

const stats = defineFunction({
  id: 'crm.stats',
  version: '1.0.0',
  input: z.object({}),
  output: z.object({ json: z.string() }),
  access: { grants: [] },
  requires: [{ id: 'log' }],
  handler: async () => ({ json: '{}' }),
});

const control = defineFunction({
  id: 'crm.control',
  version: '1.0.0',
  input: z.object({ heal: z.boolean() }),
  output: z.object({ ok: z.boolean() }),
  access: { grants: [] },
  requires: [{ id: 'log' }],
  handler: async () => ({ ok: true }),
});

export const app = defineApp({
  id: 'app-crm',
  name: 'CRM',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'events' }, { id: 'log' }],
  events: [echo],
  functions: [onPaid, onEcho, work, enqueue, stats, control],
  dependencies: {
    events: [
      { id: 'invoice.paid', range: '^1.0.0' },
      { id: 'crm.echo', range: '^1.0.0' },
    ],
  },
  grants: [
    { resource: 'function/on.invoice.paid', operations: ['invoke'] },
    { resource: 'function/on.crm.echo', operations: ['invoke'] },
    { resource: 'function/crm.work', operations: ['invoke'] },
    { resource: 'function/crm.enqueue', operations: ['invoke'] },
    { resource: 'function/crm.stats', operations: ['invoke'] },
    { resource: 'function/crm.control', operations: ['invoke'] },
  ],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
  'backend.ts': `const seen =
  globalThis.__crm_seen ??
  (globalThis.__crm_seen = {
    attempts: {}, applied: {}, events: {}, envelopes: {}, order: [],
    jobAttempts: {}, jobsApplied: {}, echoes: [], echoStopped: null, healed: false,
  });
const bump = (m, k) => { m[k] = (m[k] ?? 0) + 1; return m[k]; };

export const handlers = {
  'on.invoice.paid': async (ctx, input) => {
    const id = input.payload.invoiceId;
    const attempt = bump(seen.attempts, id);
    if (id.startsWith('fail-') && !seen.healed) throw new Error('poison:' + id);
    if (id.startsWith('flaky-') && attempt <= 2) throw new Error('transient:' + id);
    bump(seen.applied, id);
    seen.events[id] = input.id;
    seen.envelopes[id] = input;
    seen.order.push(id);
    ctx.log.info('paid', { invoiceId: id });
    return { ok: true, invoiceId: id };
  },
  'on.crm.echo': async (ctx, input) => {
    seen.echoes.push(input.payload.n);
    try {
      await ctx.events.emit('crm.echo', { n: input.payload.n + 1 });
    } catch (e) {
      seen.echoStopped = String((e && e.code) || e);
    }
    return { ok: true };
  },
  'crm.work': async (ctx, input) => {
    const key = String(input.n !== undefined ? input.n : input.fireId);
    const attempt = bump(seen.jobAttempts, key);
    if (input.mode === 'fail') throw new Error('job-fail');
    if (input.mode === 'flaky' && attempt <= 1) throw new Error('job-flaky');
    if (input.ms) await new Promise((r) => setTimeout(r, input.ms));
    bump(seen.jobsApplied, key);
    return { ok: true };
  },
  'crm.enqueue': async (ctx, input) => {
    const opts = { dedupeKey: input.dedupeKey ?? 'job-' + input.n };
    if (input.maxAttempts !== undefined) opts.maxAttempts = input.maxAttempts;
    if (input.delayMs !== undefined) opts.delayMs = input.delayMs;
    const payload = { n: input.n };
    if (input.mode) payload.mode = input.mode;
    if (input.ms) payload.ms = input.ms;
    const result = await ctx.jobs.enqueue('crm.work', payload, opts);
    return { jobId: result.jobId };
  },
  'crm.stats': async () => ({ json: JSON.stringify(seen) }),
  'crm.control': async (ctx, input) => {
    seen.healed = input.heal;
    return { ok: true };
  },
};
`,
};

type Built = Awaited<ReturnType<typeof buildFixtureArtifact>>;
let prodArt!: Built;
let consArt!: Built;

beforeAll(async () => {
  const prodDir = makeTmpDir('events-prod');
  dirs.push(prodDir);
  writeAppProject(prodDir, PRODUCER);
  prodArt = await buildFixtureArtifact(prodDir);

  const consDir = makeTmpDir('events-cons');
  dirs.push(consDir);
  writeAppProject(consDir, CONSUMER);
  consArt = await buildFixtureArtifact(consDir);
}, 240_000);

interface Env {
  readonly root: string;
  runner: RunningRunner;
  readonly ownerId: string;
  readonly scope: CallerScope;
  readonly clock: ControllableClockFixture;
  readonly consumerInstallationId: string;
}

function startOn(root: string, clock: ControllableClockFixture): Promise<RunningRunner> {
  return startRunner({
    root,
    testMode: true,
    port: 0,
    eventsTestHooks: {
      clock,
      // Zero jitter: backoff is exactly base * 2^(attempt-1).
      random: new SequenceRandomFixture([0]),
      leaseMs: 5_000,
      autoStart: false,
    },
  }).then((runner) => {
    runners.push(runner);
    return runner;
  });
}

function stopRunner(runner: RunningRunner): Promise<void> {
  const i = runners.indexOf(runner);
  if (i >= 0) runners.splice(i, 1);
  return runner.stop();
}

async function boot(start = T0): Promise<Env> {
  const root = makeTmpDir('events-ws');
  dirs.push(root);
  initWorkspace(root, { name: 'events' });
  const clock = createControllableClockFixture(new Date(start));
  const runner = await startOn(root, clock);
  const paths = workspacePaths(root);
  const { db } = openControlDb(paths.controlDb);
  const owner = db
    .prepare(
      `SELECT u.id FROM users u
       JOIN role_assignments ra ON ra.user_id = u.id
       JOIN roles r ON r.id = ra.role_id
       WHERE r.name = 'owner' LIMIT 1`,
    )
    .get() as { id: string };
  const reg = createAppRegistry(db);
  placeArtifact(db, paths.artifactsDir, prodArt.dir, prodArt.digest);
  const prod = await activateAppWithEvents({
    reg,
    manifest: prodArt.manifest,
    artifactDigest: prodArt.digest,
    approvedGrants: prodArt.manifest.grants,
  });
  placeArtifact(db, paths.artifactsDir, consArt.dir, consArt.digest);
  const cons = await activateAppWithEvents({
    reg,
    manifest: consArt.manifest,
    artifactDigest: consArt.digest,
    approvedGrants: consArt.manifest.grants,
    parent: prod.snapshot,
    priorManifests: [prodArt.manifest],
  });
  db.close();
  const scope = callerScopeSchema.parse({
    workspaceId: runner.workspace.file.workspaceId,
    environmentId: runner.workspace.file.environmentId,
    actor: { kind: 'user', id: owner.id },
    depth: 0,
  });
  return {
    root,
    runner,
    ownerId: owner.id,
    scope,
    clock,
    consumerInstallationId: cons.installationId,
  };
}

async function invoke(env: Env, contractId: string, input: JsonValue): Promise<JsonValue> {
  return env.runner.functions.invokeFunction({ caller: env.scope, contractId, input });
}

interface Stats {
  attempts: Record<string, number>;
  applied: Record<string, number>;
  events: Record<string, string>;
  envelopes: Record<string, Json>;
  order: string[];
  jobAttempts: Record<string, number>;
  jobsApplied: Record<string, number>;
  echoes: number[];
  echoStopped: string | null;
  healed: boolean;
}

async function stats(env: Env): Promise<Stats> {
  const out = (await invoke(env, 'crm.stats', {})) as { json: string };
  return JSON.parse(out.json) as Stats;
}

async function emitPaid(
  env: Env,
  invoiceId: string,
  extra: Record<string, JsonValue> = {},
): Promise<string> {
  const out = (await invoke(env, 'invoice.emit-paid', {
    invoiceId,
    amount: 42,
    ...extra,
  })) as { eventId: string };
  return out.eventId;
}

async function tickUntil(
  env: Env,
  done: () => boolean,
  options: { advanceMs?: number; max?: number } = {},
): Promise<number> {
  const max = options.max ?? 60;
  for (let i = 1; i <= max; i++) {
    await env.runner.events.tickOnce();
    if (done()) return i;
    if (options.advanceMs) env.clock.advance(options.advanceMs);
  }
  throw new Error(`tickUntil exhausted after ${max} ticks`);
}

async function waitFor(cond: () => boolean, timeoutMs = 15_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function deliveriesOf(env: Env, eventId: string) {
  return env.runner.events.store.listDeliveries({ eventId });
}

function adminHttp(env: Env, method: string, path: string, body?: unknown, authed = true) {
  const key = readFileSync(adminKeyPath(workspacePaths(env.root)), 'utf8').trim();
  return httpCall(env.runner.port, method, path, {
    ...(authed ? { headers: { authorization: `Bearer ${key}` } } : {}),
    ...(body === undefined ? {} : { body }),
  });
}

/** Read the control DB of a (possibly stopped) workspace. */
function readControl<T>(root: string, sql: string, ...params: Array<string | number>): T[] {
  const { db } = openControlDb(workspacePaths(root).controlDb);
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

/** A trusted business-DB handle for the test (same primitives the runner uses). */
async function withBusinessDb<T>(
  root: string,
  fn: (manager: BusinessDatabaseManager) => Promise<T>,
): Promise<T> {
  const paths = workspacePaths(root);
  const { db } = openControlDb(paths.controlDb);
  const manager = new BusinessDatabaseManager({ controlDb: db, databasesDir: paths.databasesDir });
  try {
    return await fn(manager);
  } finally {
    await manager.closeAll();
    db.close();
  }
}

function createBillingDb(root: string): void {
  const paths = workspacePaths(root);
  const { db } = openControlDb(paths.controlDb);
  createLogicalDatabase(db, { alias: 'billing', databasesDir: paths.databasesDir });
  db.close();
}

/** A business mutation: insert an invoice row and enqueue the outbox event in ONE transaction. */
async function payInvoice(
  manager: BusinessDatabaseManager,
  invoiceId: string,
  eventType = 'invoice.paid@1.0.0',
  payload: unknown = { invoiceId, amount: 42 },
): Promise<string> {
  return manager.transaction('billing', (tx) => {
    tx.run(
      'CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, amount INTEGER NOT NULL) STRICT',
    );
    tx.run('INSERT INTO invoices (id, amount) VALUES (?, ?)', [invoiceId, 42]);
    return tx.enqueueOutbox(eventType, payload).id;
  });
}

describe('12.01 event contracts, validation, identity', () => {
  it('lists contracts from the active release and enforces payload validation on every path', async () => {
    const env = await boot();
    const { runner } = env;

    // Contract published by the active release.
    const listed = await adminHttp(env, 'GET', '/_admin/events');
    expect(listed.status).toBe(200);
    const paid = (listed.body.data.events as Json[]).find((e) => e.eventType === 'invoice.paid');
    expect(paid).toMatchObject({
      version: '1.0.0',
      producerAppId: 'app-invoice',
      deliverySemantics: 'at-least-once',
    });
    expect(paid.payloadDigest).toMatch(/^sha256:/);

    // Admin channel is default-deny.
    expect((await adminHttp(env, 'GET', '/_admin/events', undefined, false)).status).toBe(401);

    // publish-test: valid payload fans out to the pinned subscriber…
    const ok = await adminHttp(env, 'POST', '/_admin/events/publish-test', {
      eventType: 'invoice.paid',
      payload: { invoiceId: 'pt-1', amount: 5 },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.eventId).toMatch(/^evt_/);
    expect(deliveriesOf(env, ok.body.data.eventId)).toHaveLength(1);

    // …bad payload is rejected before anything is persisted.
    const before = runner.events.store.listDeliveries({ limit: 1000 }).length;
    const wrongType = await adminHttp(env, 'POST', '/_admin/events/publish-test', {
      eventType: 'invoice.paid',
      payload: { invoiceId: 7, amount: 'x' },
    });
    expect(wrongType.status).toBe(422);
    expect(wrongType.body.error.code).toBe('VALIDATION_FAILED');
    const missing = await adminHttp(env, 'POST', '/_admin/events/publish-test', {
      eventType: 'invoice.paid',
      payload: { invoiceId: 'only' },
    });
    expect(missing.status).toBe(422);
    const unknown = await adminHttp(env, 'POST', '/_admin/events/publish-test', {
      eventType: 'invoice.nope',
      payload: {},
    });
    expect(unknown.status).toBe(404);
    expect(runner.events.store.listDeliveries({ limit: 1000 }).length).toBe(before);

    // The same validation protects ctx.events.emit from a real app child.
    const bad = (await invoke(env, 'invoice.emit-bad', {})) as { code: string };
    expect(bad.code).toBe('VALIDATION_FAILED');
    expect(runner.events.store.listDeliveries({ limit: 1000 }).length).toBe(before);
  }, 180_000);

  it('denies emitting an event the app did not declare in provides.events', async () => {
    const env = await boot();
    const before = env.runner.events.store.listDeliveries({ limit: 1000 }).length;
    const out = (await invoke(env, 'invoice.emit-undeclared', {})) as { code: string };
    expect(out.code).toBe('PERMISSION_DENIED');
    expect(env.runner.events.store.listDeliveries({ limit: 1000 }).length).toBe(before);
  }, 180_000);

  it('event ids are immutable across retries; correlation is carried; producer-claimed causation is stored', async () => {
    const env = await boot();
    const eventId = await emitPaid(env, 'flaky-id', {
      correlationId: 'cor_test_1',
      causationId: 'evt_manual_cause',
    });
    expect(eventId).toMatch(/^evt_/);

    const [initial] = deliveriesOf(env, eventId);
    expect(initial).toMatchObject({
      eventId,
      correlationId: 'cor_test_1',
      causationId: 'evt_manual_cause',
      producerAppId: 'app-invoice',
      subscriberAppId: 'app-crm',
      pinnedEventVersion: '1.0.0',
      source: 'emit',
    });
    expect(initial!.payloadDigest).toMatch(/^sha256:/);

    // Fails twice (transient), succeeds on attempt 3 — same event id every time.
    await tickUntil(env, () => deliveriesOf(env, eventId)[0]!.status === 'delivered', {
      advanceMs: 600_000,
    });
    const s = await stats(env);
    expect(s.attempts['flaky-id']).toBe(3);
    expect(s.applied['flaky-id']).toBe(1);
    expect(s.events['flaky-id']).toBe(eventId);
    expect(s.envelopes['flaky-id']).toMatchObject({
      id: eventId,
      type: 'invoice.paid',
      version: '1.0.0',
      correlationId: 'cor_test_1',
      causationId: 'evt_manual_cause',
      payload: { invoiceId: 'flaky-id', amount: 42 },
    });
    // Immutable payload: digest unchanged after delivery.
    expect(deliveriesOf(env, eventId)[0]!.payloadDigest).toBe(initial!.payloadDigest);
  }, 180_000);
});

describe('12.02 transactional outbox → control queue relay', () => {
  it('business mutation + outbox commit atomically; relay delivers exactly once; rollback leaves nothing', async () => {
    const env = await boot();
    createBillingDb(env.root);

    // Rolled-back mutation leaves neither a row nor an outbox event.
    await withBusinessDb(env.root, async (manager) => {
      await manager.run(
        'billing',
        'CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, amount INTEGER NOT NULL) STRICT',
      );
      await expect(
        manager.transaction('billing', (tx) => {
          tx.run(
            'CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, amount INTEGER NOT NULL) STRICT',
          );
          tx.run('INSERT INTO invoices (id, amount) VALUES (?, ?)', ['inv-rb', 1]);
          tx.enqueueOutbox('invoice.paid@1.0.0', { invoiceId: 'inv-rb', amount: 1 });
          throw new Error('abort');
        }),
      ).rejects.toBeDefined();
      expect(await manager.all('billing', 'SELECT id FROM invoices')).toHaveLength(0);
      expect(await manager.claimOutbox('billing', 10)).toHaveLength(0);
    });

    // Committed mutation: row and outbox event appear together, undispatched.
    const outboxId = await withBusinessDb(env.root, async (manager) => {
      const id = await payInvoice(manager, 'inv-ob-1');
      expect(await manager.all('billing', 'SELECT id FROM invoices')).toHaveLength(1);
      const pending = await manager.claimOutbox('billing', 10);
      expect(pending.map((p) => p.id)).toEqual([id]);
      return id;
    });
    expect(deliveriesOf(env, outboxId)).toHaveLength(0);

    // Dispatcher relays into the control queue and the real handler runs.
    await tickUntil(env, () => deliveriesOf(env, outboxId).some((d) => d.status === 'delivered'));
    const [delivery] = deliveriesOf(env, outboxId);
    expect(delivery).toMatchObject({
      eventId: outboxId,
      source: 'outbox',
      status: 'delivered',
      pinnedEventVersion: '1.0.0',
    });
    expect(delivery!.outboxSeq).toBeGreaterThanOrEqual(1);
    expect(delivery!.sourceDatabaseId).toMatch(/^db_/);
    expect((await stats(env)).applied['inv-ob-1']).toBe(1);

    // Outbox row acknowledged, and further ticks never re-deliver.
    await withBusinessDb(env.root, async (manager) => {
      expect(await manager.claimOutbox('billing', 10)).toHaveLength(0);
    });
    for (let i = 0; i < 3; i++) await env.runner.events.tickOnce();
    expect(deliveriesOf(env, outboxId)).toHaveLength(1);
    expect((await stats(env)).applied['inv-ob-1']).toBe(1);
  }, 180_000);

  it('recovers a crash between control-DB transfer and outbox acknowledgment without duplicating', async () => {
    const env = await boot();
    createBillingDb(env.root);
    const id = await withBusinessDb(env.root, (m) => payInvoice(m, 'inv-crash'));

    await tickUntil(env, () => deliveriesOf(env, id).some((d) => d.status === 'delivered'));
    const [first] = deliveriesOf(env, id);

    // Simulate the crash window: control DB has the delivery, but the business-DB ack was lost.
    await withBusinessDb(env.root, async (manager) => {
      await manager.run(
        'billing',
        'UPDATE _platform_outbox SET dispatched_at = NULL WHERE id = ?',
        [id],
      );
      expect(await manager.claimOutbox('billing', 10)).toHaveLength(1);
    });

    for (let i = 0; i < 3; i++) await env.runner.events.tickOnce();

    // Idempotent insertion: still exactly one delivery row (same id), still applied once, ack restored.
    const after = deliveriesOf(env, id);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(first!.id);
    expect((await stats(env)).applied['inv-crash']).toBe(1);
    await withBusinessDb(env.root, async (manager) => {
      expect(await manager.claimOutbox('billing', 10)).toHaveLength(0);
    });
  }, 180_000);

  it('events committed while the runner is stopped are not delivered until a runner starts, then are', async () => {
    const env = await boot();
    createBillingDb(env.root);
    await stopRunner(env.runner);

    const id = await withBusinessDb(env.root, (m) => payInvoice(m, 'inv-offline'));
    // Nothing runs while the process is off: no delivery, no claim of progress.
    expect(
      readControl(env.root, 'SELECT id FROM event_deliveries WHERE event_id = ?', id),
    ).toHaveLength(0);

    env.runner = await startOn(env.root, env.clock);
    await tickUntil(env, () => deliveriesOf(env, id).some((d) => d.status === 'delivered'));
    expect((await stats(env)).applied['inv-offline']).toBe(1);
  }, 180_000);

  it('a contract-violating outbox row cannot block healthy events behind it', async () => {
    const env = await boot();
    createBillingDb(env.root);
    const [poison, good] = await withBusinessDb(env.root, async (manager) => {
      const p = await payInvoice(manager, 'inv-poison', 'invoice.paid@1.0.0', {
        invoiceId: 5,
        amount: 'nope',
      });
      const g = await payInvoice(manager, 'inv-after-poison');
      return [p, g] as const;
    });

    await tickUntil(env, () => deliveriesOf(env, good!).some((d) => d.status === 'delivered'));
    expect(deliveriesOf(env, poison!)).toHaveLength(0);
    await withBusinessDb(env.root, async (manager) => {
      // Poison was acknowledged (logged + dropped), not retried forever.
      expect(await manager.claimOutbox('billing', 10)).toHaveLength(0);
    });
  }, 180_000);
});

describe('12.03 subscriptions, retry/backoff, dead letters, replay, idempotent redelivery', () => {
  it('resolves subscriptions against pinned contracts; disabled subscribers get no new fan-out', async () => {
    const env = await boot();
    const subs = env.runner.events.subscriptions.forEvent('invoice.paid');
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      subscriberAppId: 'app-crm',
      handlerFunctionId: 'on.invoice.paid',
      pinnedEventVersion: '1.0.0',
      eventType: 'invoice.paid',
    });
    expect(subs[0]!.subscriberInstallationId).toBe(env.consumerInstallationId);

    // A queued delivery is retained when the subscriber is disabled; new events skip it.
    const queued = env.runner.events.publishTest('invoice.paid', { invoiceId: 'q-1', amount: 1 });
    const { db } = openControlDb(workspacePaths(env.root).controlDb);
    db.prepare(`UPDATE installations SET status = 'disabled' WHERE id = ?`).run(
      env.consumerInstallationId,
    );
    db.close();
    const afterDisable = env.runner.events.publishTest('invoice.paid', {
      invoiceId: 'q-2',
      amount: 1,
    });
    expect(deliveriesOf(env, queued.eventId)).toHaveLength(1);
    expect(deliveriesOf(env, afterDisable.eventId)).toHaveLength(0);
    expect(env.runner.events.subscriptions.forEvent('invoice.paid')).toHaveLength(0);
  }, 180_000);

  it('retries with exponential backoff, dead-letters at max attempts, and replays explicitly', async () => {
    const env = await boot();
    const { runner, clock } = env;
    const eventId = await emitPaid(env, 'fail-1');
    const row = () => deliveriesOf(env, eventId)[0]!;

    const delays: number[] = [];
    // First attempt fails; the next attempt is not claimable before its backoff elapses.
    await runner.events.tickOnce();
    expect(row()).toMatchObject({ status: 'pending', attemptCount: 1 });
    expect(row().lastError).toBeTruthy();
    delays.push(Date.parse(row().nextAttemptAt) - clock.now().getTime());
    expect(delays[0]).toBe(500);

    expect((await runner.events.tickOnce()).deliveries).toBe(0);
    clock.advance(499);
    expect((await runner.events.tickOnce()).deliveries).toBe(0);
    clock.advance(1);

    // Drive through the remaining attempts, recording each backoff.
    for (let i = 0; i < 20 && row().status !== 'dead_lettered'; i++) {
      const before = row().attemptCount;
      await runner.events.tickOnce();
      expect(row().attemptCount).toBe(before + 1);
      if (row().status === 'pending') {
        delays.push(Date.parse(row().nextAttemptAt) - clock.now().getTime());
        clock.advance(delays[delays.length - 1]!);
      }
    }
    expect(delays).toEqual([500, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000]);
    expect(row()).toMatchObject({ status: 'dead_lettered', attemptCount: 8 });

    const s1 = await stats(env);
    expect(s1.attempts['fail-1']).toBe(8);
    expect(s1.applied['fail-1']).toBeUndefined();

    // Dead letter is operator-visible over the admin channel.
    const dls = await adminHttp(env, 'GET', '/_admin/events/dead-letters');
    expect(dls.status).toBe(200);
    const dl = (dls.body.data.deadLetters as Json[]).find((d) => d.eventId === eventId);
    expect(dl).toMatchObject({ reason: 'max_attempts', replayedAt: null });

    // Nothing auto-replays; heal the handler, then replay explicitly.
    for (let i = 0; i < 3; i++) await runner.events.tickOnce();
    expect((await stats(env)).attempts['fail-1']).toBe(8);
    await invoke(env, 'crm.control', { heal: true });

    const replay = await adminHttp(env, 'POST', '/_admin/events/replay', { id: dl.id });
    expect(replay.status).toBe(200);
    expect(replay.body.data.eventId).not.toBe(eventId);
    expect(replay.body.data.deliveryIds).toHaveLength(1);
    await tickUntil(
      env,
      () => deliveriesOf(env, replay.body.data.eventId)[0]?.status === 'delivered',
    );
    const s2 = await stats(env);
    expect(s2.applied['fail-1']).toBe(1);

    // Replaying the same dead letter twice is refused.
    const again = await adminHttp(env, 'POST', '/_admin/events/replay', { id: dl.id });
    expect(again.status).toBe(409);
    expect(
      (
        (await adminHttp(env, 'GET', '/_admin/events/dead-letters')).body.data.deadLetters as Json[]
      ).find((d) => d.id === dl.id).replayedAt,
    ).not.toBeNull();
  }, 180_000);

  it('duplicate delivery of the same event does not double-apply (idempotent by event id)', async () => {
    const env = await boot();
    const eventId = await emitPaid(env, 'dup-1');
    await tickUntil(env, () => deliveriesOf(env, eventId)[0]!.status === 'delivered');
    expect((await stats(env)).attempts['dup-1']).toBe(1);

    // Crash window: handler finished but the ack was lost → the delivery is pending again.
    const { db } = openControlDb(workspacePaths(env.root).controlDb);
    db.prepare(
      `UPDATE event_deliveries
       SET status = 'pending', delivered_at = NULL, next_attempt_at = ?
       WHERE event_id = ?`,
    ).run(new Date(env.clock.now().getTime() - 1).toISOString(), eventId);
    db.close();

    await tickUntil(env, () => deliveriesOf(env, eventId)[0]!.status === 'delivered');
    const s = await stats(env);
    expect(s.attempts['dup-1']).toBe(1); // handler body ran once…
    expect(s.applied['dup-1']).toBe(1); // …effect applied once.
    expect(deliveriesOf(env, eventId)).toHaveLength(1);

    // A *different* event is a new fact and is applied separately (no content dedup).
    const other = await emitPaid(env, 'dup-1');
    await tickUntil(env, () => deliveriesOf(env, other)[0]!.status === 'delivered');
    expect((await stats(env)).applied['dup-1']).toBe(2);
  }, 180_000);

  it('delivers in order within a partition key', async () => {
    const env = await boot();
    const ids: string[] = [];
    for (const inv of ['ord-a', 'ord-b', 'ord-c']) {
      ids.push(await emitPaid(env, inv, { partition: 'P1' }));
    }
    await tickUntil(env, () => ids.every((id) => deliveriesOf(env, id)[0]!.status === 'delivered'));
    expect((await stats(env)).order).toEqual(['ord-a', 'ord-b', 'ord-c']);
  }, 180_000);

  it('bounds recursion (causation depth) and fan-out', async () => {
    const env = await boot();
    // A handler that re-emits the event that triggered it can only go MAX_EVENT_CHAIN_DEPTH deep.
    env.runner.events.publishTest('crm.echo', { n: 0 });
    await tickUntil(env, () => false, { max: MAX_EVENT_CHAIN_DEPTH + 4 }).catch(() => undefined);
    const s = await stats(env);
    expect(s.echoes).toEqual(Array.from({ length: MAX_EVENT_CHAIN_DEPTH + 1 }, (_, i) => i));
    expect(s.echoStopped).toBe('RESOURCE_EXHAUSTED');
    expect(
      env.runner.events.store
        .listDeliveries({ limit: 1000 })
        .filter((d) => d.status !== 'delivered'),
    ).toHaveLength(0);

    expect(() => assertFanOutBound(MAX_FANOUT_PER_EVENT)).not.toThrow();
    expect(() => assertFanOutBound(MAX_FANOUT_PER_EVENT + 1)).toThrowError(
      expect.objectContaining({ code: 'RESOURCE_EXHAUSTED' }) as Error,
    );
  }, 180_000);

  it('recovers a delivery whose lease was held by a runner that died, including across restart', async () => {
    const env = await boot();
    const eventId = await emitPaid(env, 'lease-1');
    const [d] = deliveriesOf(env, eventId);

    // A "previous runner" leased it for 1s and crashed before running the handler.
    const claimed = env.runner.events.store.claimDeliveries({
      owner: 'dead-runner',
      limit: 10,
      leaseMs: 1_000,
      now: env.clock.now(),
    });
    expect(claimed.map((c) => c.id)).toEqual([d!.id]);
    await stopRunner(env.runner);
    env.runner = await startOn(env.root, env.clock);

    // While the lease is live nobody else may take it…
    expect((await env.runner.events.tickOnce()).deliveries).toBe(0);
    expect(deliveriesOf(env, eventId)[0]).toMatchObject({
      status: 'leased',
      leaseOwner: 'dead-runner',
    });
    // …after expiry the new runner reclaims and delivers it.
    env.clock.advance(1_001);
    await tickUntil(env, () => deliveriesOf(env, eventId)[0]!.status === 'delivered');
    expect(deliveriesOf(env, eventId)[0]!.attemptCount).toBe(2);
    expect((await stats(env)).applied['lease-1']).toBe(1);
  }, 180_000);

  it('dead-letters a payload version that does not match the subscriber pin (store-level)', async () => {
    const env = await boot();
    const sub = env.runner.events.subscriptions.forEvent('invoice.paid')[0]!;
    env.runner.events.store.insertDeliveries([
      {
        eventId: 'evt_incompat',
        eventType: 'invoice.paid',
        eventVersion: '9.9.9',
        payload: { invoiceId: 'x', amount: 1 },
        source: 'publish-test',
        subscriberInstallationId: sub.subscriberInstallationId,
        subscriberAppId: sub.subscriberAppId,
        handlerFunctionId: sub.handlerFunctionId,
        handlerFunctionVersion: sub.handlerFunctionVersion,
        pinnedEventVersion: sub.pinnedEventVersion,
        initialStatus: 'dead_lettered',
        deadLetterReason: 'incompatible_payload_version',
      },
    ]);
    expect(
      env.runner.events.store
        .listDeadLetters()
        .some((x) => x.eventId === 'evt_incompat' && x.reason === 'incompatible_payload_version'),
    ).toBe(true);
    // The handler is never called for it.
    await env.runner.events.tickOnce();
    expect((await stats(env)).attempts['x']).toBeUndefined();
  }, 180_000);
});

describe('12.04 ctx.jobs.enqueue, status, attempts, cancellation, lease recovery', () => {
  it('enqueues from a real app child, dedupes, runs the handler, records attempts', async () => {
    const env = await boot();
    const a = (await invoke(env, 'crm.enqueue', { n: 1 })) as { jobId: string };
    const b = (await invoke(env, 'crm.enqueue', { n: 1 })) as { jobId: string };
    expect(a.jobId).toBe(b.jobId);
    expect(env.runner.events.store.getJob(a.jobId)).toMatchObject({
      status: 'pending',
      attemptCount: 0,
      appId: 'app-crm',
      handlerFunctionId: 'crm.work',
      dedupeKey: 'job-1',
    });

    await tickUntil(env, () => env.runner.events.store.getJob(a.jobId)!.status === 'completed');
    const job = env.runner.events.store.getJob(a.jobId)!;
    expect(job).toMatchObject({ status: 'completed', attemptCount: 1, leaseOwner: null });
    expect(job.completedAt).not.toBeNull();
    const attempts = readControl<{ attempt_number: number; outcome: string }>(
      env.root,
      'SELECT attempt_number, outcome FROM job_attempts WHERE job_id = ?',
      a.jobId,
    );
    expect(attempts).toEqual([{ attempt_number: 1, outcome: 'success' }]);
    expect((await stats(env)).jobsApplied['1']).toBe(1);

    // Status is visible over the admin channel (the CLI's `job show` / `job list`).
    const shown = await adminHttp(env, 'GET', `/_admin/jobs/${a.jobId}`);
    expect(shown.body.data.job).toMatchObject({ id: a.jobId, status: 'completed' });
    const cli = await adminCall<{ jobs: Json[] }>(
      workspacePaths(env.root),
      env.runner.workspace.file.workspaceId,
      'GET',
      '/_admin/jobs',
    );
    expect(cli.jobs.some((j) => j.id === a.jobId)).toBe(true);
  }, 180_000);

  it('retries an ordinary handler failure with backoff, then dead-letters at max attempts', async () => {
    const env = await boot();
    const failing = (await invoke(env, 'crm.enqueue', {
      n: 2,
      mode: 'fail',
      maxAttempts: 3,
    })) as { jobId: string };
    const flaky = (await invoke(env, 'crm.enqueue', { n: 3, mode: 'flaky' })) as { jobId: string };
    const { store } = env.runner.events;

    await env.runner.events.tickOnce();
    expect(store.getJob(failing.jobId)).toMatchObject({ status: 'pending', attemptCount: 1 });
    expect(store.getJob(failing.jobId)!.lastError).toBeTruthy();
    expect(Date.parse(store.getJob(failing.jobId)!.nextAttemptAt) - env.clock.now().getTime()).toBe(
      500,
    );
    // Not runnable before backoff elapses.
    expect((await env.runner.events.tickOnce()).jobs).toBe(0);

    await tickUntil(env, () => store.getJob(failing.jobId)!.status === 'dead_lettered', {
      advanceMs: 600_000,
    });
    expect(store.getJob(failing.jobId)).toMatchObject({ status: 'dead_lettered', attemptCount: 3 });
    expect(
      readControl<{ outcome: string }>(
        env.root,
        'SELECT outcome FROM job_attempts WHERE job_id = ? ORDER BY attempt_number',
        failing.jobId,
      ).map((r) => r.outcome),
    ).toEqual(['failure', 'failure', 'failure']);

    await tickUntil(env, () => store.getJob(flaky.jobId)!.status === 'completed', {
      advanceMs: 600_000,
    });
    expect(store.getJob(flaky.jobId)).toMatchObject({ status: 'completed', attemptCount: 2 });
    const s = await stats(env);
    expect(s.jobAttempts['2']).toBe(3);
    expect(s.jobsApplied['2']).toBeUndefined();
    expect(s.jobsApplied['3']).toBe(1);
  }, 180_000);

  it('cancels a pending job (never runs) and a leased job (stays cancelled, not resurrected)', async () => {
    const env = await boot();
    const { store } = env.runner.events;

    const delayed = (await invoke(env, 'crm.enqueue', { n: 4, delayMs: 60_000 })) as {
      jobId: string;
    };
    expect((await env.runner.events.tickOnce()).jobs).toBe(0);
    const cancelled = await adminHttp(env, 'POST', '/_admin/jobs/cancel', { id: delayed.jobId });
    expect(cancelled.status).toBe(200);
    expect(store.getJob(delayed.jobId)).toMatchObject({ status: 'cancelled' });
    env.clock.advance(120_000);
    await env.runner.events.tickOnce();
    expect((await stats(env)).jobsApplied['4']).toBeUndefined();
    // Cancelling again is a conflict, not a silent success.
    expect(
      (await adminHttp(env, 'POST', '/_admin/jobs/cancel', { id: delayed.jobId })).status,
    ).toBe(409);

    // Cancel while the handler is mid-run: the row must stay cancelled once the handler returns.
    const running = (await invoke(env, 'crm.enqueue', { n: 5, ms: 700 })) as { jobId: string };
    const ticking = env.runner.events.tickOnce();
    await waitFor(() => store.getJob(running.jobId)?.status === 'leased');
    store.cancelJob(running.jobId);
    await ticking;
    expect(store.getJob(running.jobId)).toMatchObject({ status: 'cancelled', leaseOwner: null });
    env.clock.advance(120_000);
    for (let i = 0; i < 3; i++) await env.runner.events.tickOnce();
    expect(store.getJob(running.jobId)!.status).toBe('cancelled');
    // Cancellation is not cooperative: the in-flight handler ran to completion exactly once.
    expect((await stats(env)).jobsApplied['5']).toBe(1);
  }, 180_000);

  it('recovers a job leased by a crashed runner after expiry, across restart, without double-apply', async () => {
    const env = await boot();
    const { jobId } = (await invoke(env, 'crm.enqueue', { n: 6 })) as { jobId: string };
    const claimed = env.runner.events.store.claimJobs({
      owner: 'dead-runner',
      limit: 10,
      leaseMs: 1_000,
      now: env.clock.now(),
    });
    expect(claimed.map((j) => j.id)).toEqual([jobId]);
    await stopRunner(env.runner);
    env.runner = await startOn(env.root, env.clock);

    // Live lease: not stolen.
    expect((await env.runner.events.tickOnce()).jobs).toBe(0);
    expect(env.runner.events.store.getJob(jobId)).toMatchObject({
      status: 'leased',
      leaseOwner: 'dead-runner',
    });

    env.clock.advance(1_001);
    await tickUntil(env, () => env.runner.events.store.getJob(jobId)!.status === 'completed');
    expect(env.runner.events.store.getJob(jobId)).toMatchObject({
      status: 'completed',
      attemptCount: 2,
    });
    // The crashed attempt stays visible as unfinished; the recovery attempt succeeded.
    const attempts = readControl<{ attempt_number: number; outcome: string | null }>(
      env.root,
      'SELECT attempt_number, outcome FROM job_attempts WHERE job_id = ? ORDER BY attempt_number',
      jobId,
    );
    expect(attempts).toEqual([
      { attempt_number: 1, outcome: null },
      { attempt_number: 2, outcome: 'success' },
    ]);
    expect((await stats(env)).jobsApplied['6']).toBe(1);
  }, 180_000);

  it('enqueue is default-deny without the events capability / unknown handler', async () => {
    const env = await boot();
    const res = await adminHttp(env, 'POST', '/_admin/jobs/enqueue', {
      appId: 'app-crm',
      handler: 'crm.does-not-exist',
      payload: {},
    });
    expect(res.status).toBe(404);
    expect((await adminHttp(env, 'POST', '/_admin/jobs/enqueue', {}, false)).status).toBe(401);
    expect(env.runner.events.store.listJobs({})).toHaveLength(0);
  }, 180_000);
});

describe('12.05 schedules: occurrences, missed-run policy, runner-only execution', () => {
  async function createSchedule(env: Env, body: Record<string, unknown>) {
    const res = await adminHttp(env, 'POST', '/_admin/schedules', {
      appId: 'app-crm',
      handler: 'crm.work',
      expression: '@every 10s',
      ...body,
    });
    return res;
  }

  it('creates a schedule, fires each occurrence exactly once with a unique deterministic key', async () => {
    const env = await boot();
    const { store } = env.runner.events;
    const res = await createSchedule(env, { name: 'every-10s', missedFirePolicy: 'skip' });
    expect(res.status).toBe(200);
    const sch = res.body.data.schedule as Json;
    expect(sch).toMatchObject({
      status: 'active',
      expression: '@every 10s',
      timezone: 'UTC',
      missedFirePolicy: 'skip',
      handlerFunctionId: 'crm.work',
      nextFireAt: new Date(T0 + 10_000).toISOString(),
    });

    env.clock.set(new Date(T0 + 5_000));
    await env.runner.events.tickOnce();
    expect(store.listFires(sch.id)).toHaveLength(0);

    env.clock.set(new Date(T0 + 10_000));
    await env.runner.events.tickOnce();
    const first = new Date(T0 + 10_000).toISOString();
    const fireId = scheduleFireId(sch.id, first);
    expect(store.listFires(sch.id).map((f) => f.id)).toEqual([fireId]);
    expect(store.getFire(fireId)).toMatchObject({ status: 'enqueued', scheduledAt: first });
    expect(store.getSchedule(sch.id)).toMatchObject({
      lastFireAt: first,
      nextFireAt: new Date(T0 + 20_000).toISOString(),
    });

    // The occurrence job runs the handler once; the same instant never fires again.
    await tickUntil(env, () => store.getJob(store.getFire(fireId)!.jobId!)?.status === 'completed');
    for (let i = 0; i < 3; i++) await env.runner.events.tickOnce();
    expect(store.listFires(sch.id)).toHaveLength(1);
    expect((await stats(env)).jobsApplied[fireId]).toBe(1);
    const job = store.getJob(store.getFire(fireId)!.jobId!)!;
    expect(job.dedupeKey).toBe(fireId);
    expect(JSON.parse(job.payloadJson)).toMatchObject({
      scheduleId: sch.id,
      scheduledAt: first,
      fireId,
    });

    // Crash window: next-fire pointer rolled back to an occurrence that already fired → no re-run.
    store.updateScheduleNextFire(sch.id, first, undefined, env.clock.now());
    await env.runner.events.tickOnce();
    for (let i = 0; i < 3; i++) await env.runner.events.tickOnce();
    expect(store.listFires(sch.id)).toHaveLength(1);
    expect((await stats(env)).jobsApplied[fireId]).toBe(1);
    expect(store.listJobs({}).filter((j) => j.dedupeKey === fireId)).toHaveLength(1);

    // Next occurrence is a distinct key.
    env.clock.set(new Date(T0 + 20_000));
    await tickUntil(env, () => store.listFires(sch.id).length === 2);
    const keys = new Set(store.listFires(sch.id).map((f) => f.id));
    expect(keys.size).toBe(2);

    // Pause/resume/delete over the admin channel.
    expect(
      (await adminHttp(env, 'POST', '/_admin/schedules/pause', { id: sch.id })).body.data.schedule
        .status,
    ).toBe('paused');
    env.clock.set(new Date(T0 + 600_000));
    await env.runner.events.tickOnce();
    expect(store.listFires(sch.id)).toHaveLength(2);
    expect(
      (await adminHttp(env, 'POST', '/_admin/schedules/delete', { id: sch.id })).body.data.schedule
        .status,
    ).toBe('deleted');
  }, 180_000);

  it('applies the missed-run policy after downtime; nothing runs while the runner is off', async () => {
    const env = await boot();
    const mk = async (name: string, extra: Record<string, unknown>) =>
      (await createSchedule(env, { name, ...extra })).body.data.schedule.id as string;
    const skipId = await mk('p-skip', { missedFirePolicy: 'skip' });
    const onceId = await mk('p-once', { missedFirePolicy: 'fire-once' });
    const catchId = await mk('p-catch', { missedFirePolicy: 'catch-up', catchUpLimit: 3 });

    env.clock.set(new Date(T0 + 5_000));
    await env.runner.events.tickOnce();
    await stopRunner(env.runner);

    // Wall clock moves on while the process is off: no fires, no jobs, no deliveries.
    env.clock.set(new Date(T0 + 55_000));
    expect(readControl(env.root, 'SELECT id FROM schedule_fires')).toHaveLength(0);
    expect(readControl(env.root, 'SELECT id FROM jobs')).toHaveLength(0);

    env.runner = await startOn(env.root, env.clock);
    const { store } = env.runner.events;
    await env.runner.events.tickOnce();
    const at = (n: number) => new Date(T0 + n * 1_000).toISOString();
    const fired = (id: string) =>
      store
        .listFires(id)
        .map((f) => f.scheduledAt)
        .sort();

    // skip: the occurrences were missed (a later one is also due) → none fire; pointer jumps ahead.
    expect(fired(skipId)).toEqual([]);
    expect(store.getSchedule(skipId)).toMatchObject({ lastFireAt: null, nextFireAt: at(60) });
    // fire-once: exactly one catch-up fire however many were missed.
    expect(fired(onceId)).toEqual([at(10)]);
    expect(store.getSchedule(onceId)).toMatchObject({ lastFireAt: at(10), nextFireAt: at(60) });
    // catch-up: oldest-first, bounded by catchUpLimit; the rest are dropped, not queued.
    expect(fired(catchId)).toEqual([at(10), at(20), at(30)]);
    expect(store.getSchedule(catchId)).toMatchObject({ lastFireAt: at(30), nextFireAt: at(60) });

    // On-time occurrence fires under every policy.
    env.clock.set(new Date(T0 + 60_000));
    await env.runner.events.tickOnce();
    expect(fired(skipId)).toEqual([at(60)]);
    expect(fired(onceId)).toEqual([at(10), at(60)]);
    expect(fired(catchId)).toEqual([at(10), at(20), at(30), at(60)]);
    await env.runner.events.tickOnce();
    expect(store.listFires(skipId)).toHaveLength(1);

    // Every fire enqueued exactly one job and the handler applied each exactly once.
    const allFires = [skipId, onceId, catchId].flatMap((id) => store.listFires(id));
    expect(allFires).toHaveLength(1 + 2 + 4);
    await tickUntil(env, () =>
      allFires.every((f) => store.getJob(store.getFire(f.id)!.jobId!)!.status === 'completed'),
    );
    const s = await stats(env);
    expect(Object.keys(s.jobsApplied).sort()).toEqual(allFires.map((f) => f.id).sort());
    expect(Object.values(s.jobsApplied).every((n) => n === 1)).toBe(true);
  }, 180_000);

  it('computes next occurrence in the schedule timezone across DST; rejects invalid input', async () => {
    const env = await boot(Date.parse('2030-03-09T15:00:00.000Z'));
    // 09:00 America/New_York; DST starts 2030-03-10 02:00 (EST→EDT) so 09:00 local is 13:00Z.
    const res = await createSchedule(env, {
      name: 'ny-9am',
      expression: '0 9 * * *',
      timezone: 'America/New_York',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.schedule.nextFireAt).toBe('2030-03-10T13:00:00.000Z');

    env.clock.set(new Date('2030-03-10T13:00:00.000Z'));
    await env.runner.events.tickOnce();
    expect(env.runner.events.store.getSchedule(res.body.data.schedule.id)).toMatchObject({
      lastFireAt: '2030-03-10T13:00:00.000Z',
      nextFireAt: '2030-03-11T13:00:00.000Z',
    });

    const rows = () => env.runner.events.store.listSchedules({}).length;
    const before = rows();
    expect((await createSchedule(env, { name: 'bad-tz', timezone: 'Mars/Phobos' })).status).toBe(
      400,
    );
    expect(
      (await createSchedule(env, { name: 'bad-expr', expression: 'every banana' })).status,
    ).toBe(400);
    expect(
      (await createSchedule(env, { name: 'too-fast', expression: '@every 100ms' })).status,
    ).toBe(400);
    expect(
      (await createSchedule(env, { name: 'bad-policy', missedFirePolicy: 'yolo' })).status,
    ).toBe(400);
    expect((await createSchedule(env, { name: 'no-handler', handler: 'crm.nope' })).status).toBe(
      404,
    );
    expect(rows()).toBe(before);
  }, 180_000);

  it('registers the CLI commands that front these admin routes', () => {
    const paths = commands.map((c) => c.path.join(' '));
    for (const p of [
      'event list',
      'event publish-test',
      'event deliveries',
      'event dead-letters',
      'event replay',
      'job list',
      'job enqueue',
      'job cancel',
      'job show',
      'schedule list',
      'schedule create',
      'schedule pause',
      'schedule resume',
      'schedule delete',
      'schedule fires',
    ]) {
      expect(paths).toContain(p);
    }
  });
});

describe('capability surface', () => {
  it('runtime-info lists events and workflows available (no fabricated success)', async () => {
    const { createRunnerCapabilities } = await import('../src/runtime/runtime-info.js');
    const caps = await createRunnerCapabilities().discover(undefined);
    expect(caps.capabilities.find((c: { id: string }) => c.id === 'events')?.status).toBe(
      'available',
    );
    expect(caps.capabilities.find((c: { id: string }) => c.id === 'workflows')?.status).toBe(
      'available',
    );
  });
});
