/**
 * PHASE 11 EXIT GATE — interfaces, extension composition and version negotiation.
 *
 * Two independently authored, independently compiled and independently INSTALLED apps (via the real
 * CLI + real runner + real child processes + real SQLite) compose ONE customer page:
 *
 *   crm    provides `crm.customer.profile` (slots toolbar/sidebar), implements the page, owns customers
 *   notes  extends that interface (sidebar + toolbar), owns its own notes database
 *
 * Covered: install order / dependency validation, composition from the ACTIVE release, uninstall of
 * the extender removes only its contribution (host UI and BOTH databases untouched), v1 extension on
 * compatible v2 surfaces (minor + adapted major), rejected incompatible upgrades and required-slot
 * removal, owner visibility/order/role config, bounded + isolated layout (node-id collisions,
 * components outside the slot's accepted set, a crashing contribution), no app code in shell
 * responses, and the honest `interfaces` capability.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lit, q } from '@meitheal/query';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { validateUiTree } from '@meitheal/ui-protocol';
import { commands, runCli, startRunner, type RunningRunner } from '../src/index.js';
import { createRunnerCapabilities } from '../src/runtime/runtime-info.js';
import { httpCall, type Json } from './http-helpers.js';
import { buildFixtureArtifact, makeTmpDir, writeAppProject } from './exec-helpers.js';

const T = 120_000;

/* ------------------------------------------------------------------ fixture sources */

interface CrmOptions {
  /** Implementation artifact version (independent of the interface contract version). */
  readonly version: string;
  readonly ifaceVersion: string;
  /** Context field that identifies the customer (route parameter). */
  readonly contextField: 'customerId' | 'accountId';
  readonly slots: readonly ('toolbar' | 'sidebar' | 'footer')[];
  readonly adapters?: string;
}

function crmFiles(o: CrmOptions): Record<string, string> {
  const major = o.ifaceVersion.split('.')[0];
  const slotDefs = {
    toolbar: `{ id: 'toolbar', kind: 'toolbar', accepts: SLOT_ACCEPTS.actions, multiplicity: 'many', max: 4, required: true }`,
    sidebar: `{ id: 'sidebar', kind: 'sidebar-panel', accepts: SLOT_ACCEPTS.panel, multiplicity: 'many', max: 3, actions: [{ id: 'refresh' }] }`,
    footer: `{ id: 'footer', kind: 'content', accepts: SLOT_ACCEPTS.text, multiplicity: 'one' }`,
  } as const;
  const slotSrc = o.slots.map((s) => slotDefs[s]).join(',\n        ');
  const slotNodes = o.slots
    .map((s) =>
      s === 'sidebar'
        ? `Slot('sidebar', { fallback: Text({ id: 'nopanels', content: 'No panels' }) })`
        : `Slot('${s}')`,
    )
    .join(',\n        ');
  return {
    'app.ts': `import { z } from 'zod';
import { defineApp, defineFunction, defineInterface, SLOT_ACCEPTS } from '@meitheal/manifest';
import { defineSchema, table, t } from '@meitheal/schema';

const customers = defineSchema({
  id: 'crm.customers',
  version: '1.0.0',
  tables: {
    customers: table('customers', {
      id: 'tbl_customer',
      primaryKey: ['fld_id'],
      fields: { id: t.text({ id: 'fld_id' }), name: t.text({ id: 'fld_name' }) },
    }),
  },
});

const ping = defineFunction({
  id: 'crm.ping',
  version: '1.0.0',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  access: { grants: [] },
  requires: [{ id: 'log' }],
  handler: async () => ({ ok: true }),
});

export const app = defineApp({
  id: 'crm',
  name: 'CRM',
  version: '${o.version}',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }, { id: 'log' }],
  schemas: [customers],
  functions: [ping],
  interfaces: [
    defineInterface({
      id: 'crm.customer.profile',
      version: '${o.ifaceVersion}',
      kind: 'surface-slot',
      route: '/customers/:${o.contextField}',
      context: z.object({ ${o.contextField}: z.string() }),
      slots: [
        ${slotSrc}
      ],
      ${o.adapters !== undefined ? `adapters: ${o.adapters},` : ''}
    }),
  ],
  views: [
    { id: 'crm.customer.page', title: 'Customer', implements: { interface: 'crm.customer.profile', range: '^${major}.0.0' } },
  ],
  grants: [
    { resource: 'db/crm/table/tbl_customer', operations: ['read', 'create'] },
    { resource: 'interface/crm.customer.page', operations: ['read'] },
  ],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
    'backend.ts': `import { z } from 'zod';
import { Box, Heading, Slot, Text, createViewSession, defineView } from '@meitheal/ui';
export { createViewSession };

const page = defineView({
  id: 'crm.customer.page',
  version: '${o.version}',
  initialState: { who: '' },
  initialize: (context, base) => ({
    ...base,
    who: typeof context['${o.contextField}'] === 'string' ? context['${o.contextField}'] : '',
  }),
  actions: { noop: { payload: z.object({}).optional(), handler: (s) => ({ state: s }) } },
  render: (state) =>
    Box({
      id: 'root',
      children: [
        Heading({ id: 'title', content: 'Customer ' + state.who }),
        Text({ id: 'crm-only', content: 'CRM host content v${o.version}' }),
        ${slotNodes},
      ],
    }),
});
export const views = { 'crm.customer.page': page };
export const handlers = { 'crm.ping': async () => ({ ok: true }) };
`,
  };
}

interface NotesOptions {
  readonly version: string;
  readonly range: string;
  /** Extra contributions: crash, collide with host ids, violate the toolbar's accepted set. */
  readonly hostile?: boolean;
}

function notesFiles(o: NotesOptions): Record<string, string> {
  const hostileContribs = o.hostile
    ? `
        { id: 'broken', slot: 'sidebar', view: 'notes.broken', title: 'Broken', order: 50 },
        { id: 'bad-toolbar', slot: 'toolbar', view: 'notes.badtoolbar', title: 'Bad toolbar', order: 60 },`
    : '';
  const hostileViews = o.hostile
    ? `
  { id: 'notes.broken', title: 'Broken' },
  { id: 'notes.badtoolbar', title: 'Bad toolbar' },`
    : '';
  const hostileGrants = o.hostile
    ? `
    { resource: 'interface/notes.broken', operations: ['read'] },
    { resource: 'interface/notes.badtoolbar', operations: ['read'] },`
    : '';
  const hostileDefs = o.hostile
    ? `
const broken = defineView({
  id: 'notes.broken',
  version: '1.0.0',
  initialState: {},
  actions: { noop: noop() },
  render: () => {
    throw new Error('extension exploded');
  },
});
const badtoolbar = defineView({
  id: 'notes.badtoolbar',
  version: '1.0.0',
  initialState: {},
  actions: { noop: noop() },
  // Heading is NOT in the toolbar slot's accepted component set.
  render: () => Box({ id: 'tb', children: [Heading({ id: 'nope', content: 'not allowed in a toolbar' })] }),
});`
    : '';
  const hostileExport = o.hostile ? `, 'notes.broken': broken, 'notes.badtoolbar': badtoolbar` : '';
  return {
    'app.ts': `import { defineApp, defineExtension } from '@meitheal/manifest';
import { defineSchema, table, t } from '@meitheal/schema';

const notes = defineSchema({
  id: 'notesapp.notes',
  version: '1.0.0',
  tables: {
    notes: table('notes', {
      id: 'tbl_note',
      primaryKey: ['fld_id'],
      fields: {
        id: t.text({ id: 'fld_id' }),
        customer: t.text({ id: 'fld_customer' }),
        body: t.text({ id: 'fld_body' }),
      },
    }),
  },
});

export const app = defineApp({
  id: 'notes',
  name: 'Notes',
  version: '${o.version}',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }, { id: 'log' }],
  schemas: [notes],
  dependencies: { interfaces: [{ id: 'crm.customer.profile', range: '${o.range}' }] },
  views: [
    { id: 'notes.panel', title: 'Notes' },
    { id: 'notes.add', title: 'Add note' },${hostileViews}
  ],
  extensions: [
    defineExtension({
      id: 'notes.profile',
      interface: { id: 'crm.customer.profile', range: '${o.range}' },
      contributions: [
        { id: 'panel', slot: 'sidebar', view: 'notes.panel', title: 'Notes', order: 10 },
        { id: 'add', slot: 'toolbar', view: 'notes.add', title: 'Add note', order: 10 },${hostileContribs}
      ],
    }),
  ],
  grants: [
    { resource: 'db/notesapp/table/tbl_note', operations: ['read', 'create'] },
    { resource: 'interface/notes.panel', operations: ['read'] },
    { resource: 'interface/notes.add', operations: ['read'] },${hostileGrants}
  ],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
    'backend.ts': `import { z } from 'zod';
import { Box, Button, Card, Heading, Text, createViewSession, defineView } from '@meitheal/ui';
export { createViewSession };

const noop = () => ({ payload: z.object({}).optional(), handler: (s) => ({ state: s }) });

// Deliberately reuses the HOST's node ids ('root', 'title') — composition must namespace them.
const panel = defineView({
  id: 'notes.panel',
  version: '${o.version}',
  initialState: { ref: '' },
  initialize: (context, base) => ({
    ...base,
    ref: typeof context['customerId'] === 'string' ? context['customerId'] : 'NO-CONTEXT',
  }),
  actions: { noop: noop() },
  render: (state) =>
    Card({
      id: 'root',
      children: [
        Heading({ id: 'title', content: 'Notes' }),
        Text({ id: 'body', content: 'Notes for ' + state.ref + ' (v${o.version})' }),
      ],
    }),
});
const add = defineView({
  id: 'notes.add',
  version: '${o.version}',
  initialState: {},
  actions: { 'add-note': noop() },
  render: () =>
    Box({ id: 'root', children: [Button({ id: 'add', label: 'Add note', onClick: { action: 'add-note' } })] }),
});${hostileDefs}
export const views = { 'notes.panel': panel, 'notes.add': add${hostileExport} };
`,
  };
}

function altFiles(): Record<string, string> {
  return {
    'app.ts': `import { defineApp } from '@meitheal/manifest';
export const app = defineApp({
  id: 'crm-alt',
  name: 'Alternate customer page',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'log' }],
  dependencies: { interfaces: [{ id: 'crm.customer.profile', range: '^2.0.0' }] },
  views: [
    { id: 'alt.customer.page', title: 'Alt customer', implements: { interface: 'crm.customer.profile', range: '^2.0.0' } },
  ],
  grants: [{ resource: 'interface/alt.customer.page', operations: ['read'] }],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
    'backend.ts': `import { z } from 'zod';
import { Box, Heading, Slot, createViewSession, defineView } from '@meitheal/ui';
export { createViewSession };
const page = defineView({
  id: 'alt.customer.page',
  version: '1.0.0',
  initialState: { who: '' },
  initialize: (context, base) => ({
    ...base,
    who: typeof context['accountId'] === 'string' ? context['accountId'] : '',
  }),
  actions: { noop: { payload: z.object({}).optional(), handler: (s) => ({ state: s }) } },
  render: (state) =>
    Box({
      id: 'root',
      children: [Heading({ id: 'title', content: 'ALT customer ' + state.who }), Slot('sidebar'), Slot('toolbar')],
    }),
});
export const views = { 'alt.customer.page': page };
`,
  };
}

/* ------------------------------------------------------------------ harness */

let dir: string;
let root: string;
let runner: RunningRunner;
let key: string;

function admin(method: string, path: string, body?: unknown) {
  return httpCall(runner.port, method, path, {
    ...(body !== undefined ? { body } : {}),
    headers: { authorization: `Bearer ${key}` },
  });
}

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
    const body = ((): Json => {
      try {
        return text.length > 0 ? JSON.parse(text) : null;
      } catch {
        return null;
      }
    })();
    return { code, body, text: text + err.join('') };
  });
}

async function buildApp(name: string, files: Record<string, string>): Promise<string> {
  const d = makeTmpDir(name);
  dirs.push(d);
  writeAppProject(d, files);
  const built = await buildFixtureArtifact(d);
  return built.dir;
}

const dirs: string[] = [];

const INSTALL_FLAGS = ['--approve-all-requested-grants', '--approve-all-proposed-schemas'];

async function install(artifactDir: string) {
  return cli(['app', 'install', artifactDir, ...INSTALL_FLAGS]);
}

async function upgrade(appId: string, artifactDir: string, plan = false) {
  return cli(['app', 'upgrade', appId, artifactDir, ...(plan ? ['--plan'] : INSTALL_FLAGS)]);
}

async function personaSession(role: 'member' | 'viewer') {
  const made = await admin('POST', '/_admin/users', { displayName: `P ${role}`, role });
  const as = made.body.data.user.id as string;
  const ex = await admin('POST', '/_admin/exchange', { as });
  const origin = `http://127.0.0.1:${runner.port}`;
  const login = await httpCall(runner.port, 'POST', '/auth/exchange', {
    headers: { origin },
    body: { code: ex.body.data.code },
  });
  return {
    headers: {
      cookie: (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!,
      origin,
      'x-csrf-token': login.body.data.csrfToken as string,
    },
  };
}

async function ownerSession() {
  const ex = await admin('POST', '/_admin/exchange', {});
  const origin = `http://127.0.0.1:${runner.port}`;
  const login = await httpCall(runner.port, 'POST', '/auth/exchange', {
    headers: { origin },
    body: { code: ex.body.data.code },
  });
  return {
    headers: {
      cookie: (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!,
      origin,
      'x-csrf-token': login.body.data.csrfToken as string,
    },
  };
}

const preview = (context: Record<string, string>) =>
  admin('POST', '/_admin/interfaces/preview', {
    interfaceId: 'crm.customer.profile',
    context,
  });

const info = () => admin('GET', '/_admin/interfaces/info?id=crm.customer.profile');

function contributionsOf(res: { status: number; body: Json }): Array<{
  appId: string;
  contributionId: string;
  state: string;
  slot: string;
  order: number;
  adaptedFrom?: string;
  reason?: string;
}> {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.data.slots as Array<{ contributions: never[] }>).flatMap((s) => s.contributions);
}

async function queryRows(
  session: { headers: Record<string, string> },
  database: string,
  schemaId: string,
  table: string,
) {
  return httpCall(runner.port, 'POST', '/api/data/query', {
    headers: session.headers,
    body: { database, schemaId, query: q.findMany(table, {}) },
  });
}

async function insertRow(
  session: { headers: Record<string, string> },
  database: string,
  schemaId: string,
  table: string,
  row: Record<string, string>,
) {
  const res = await httpCall(runner.port, 'POST', '/api/data/query', {
    headers: session.headers,
    body: {
      database,
      schemaId,
      query: q.create(
        table,
        Object.fromEntries(Object.entries(row).map(([k, v]) => [k, lit.text(v)])),
      ),
    },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/* ------------------------------------------------------------------ the gate */

describe('phase 11 exit gate', () => {
  const art: Record<string, string> = {};

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'p11-'));
    dirs.push(dir);
    root = join(dir, 'ws');
    initWorkspace(root);
    const shell = join(dir, 'shell');
    mkdirSync(shell);
    writeFileSync(join(shell, 'index.html'), '<title>s</title>');
    runner = await startRunner({ root, shutdownGraceMs: 300, testMode: true, shellDir: shell });
    key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
    expect((await admin('POST', '/_admin/databases', { alias: 'crm' })).status).toBe(201);
    expect((await admin('POST', '/_admin/databases', { alias: 'notesapp' })).status).toBe(201);

    const v1 = { version: '1.0.0', ifaceVersion: '1.0.0', contextField: 'customerId' } as const;
    art['crm1'] = await buildApp('crm1', crmFiles({ ...v1, slots: ['toolbar', 'sidebar'] }));
    art['notes1'] = await buildApp('notes1', notesFiles({ version: '1.0.0', range: '^1.0.0' }));
  }, T);

  afterAll(async () => {
    await runner?.stop('test-cleanup').catch(() => undefined);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }, T);

  it('honest capability: `interfaces` is available only because this gate passes', async () => {
    const found = (await createRunnerCapabilities().discover(undefined)).capabilities.find(
      (c) => c.id === 'interfaces',
    );
    expect(found?.status).toBe('available');
  });

  it(
    'rejects installing the extender before its host (dependency validation before activation)',
    async () => {
      const plan = await cli(['app', 'install', art['notes1']!, '--plan']);
      expect(plan.code).toBe(1);
      expect(plan.text).toMatch(
        /crm\.customer\.profile|MISSING_DEPENDENCY|EXTENSION_TARGET_MISSING/,
      );
      const apps = await cli(['app', 'list']);
      expect(apps.body.data.apps).toEqual([]);
    },
    T,
  );

  it(
    'two independently installed apps compose ONE page; uninstalling the extender removes only its contribution',
    async () => {
      // CRM alone: the page renders, the slot shows its fallback.
      const crm = await install(art['crm1']!);
      expect(crm.code, crm.text).toBe(0);
      const alone = await preview({ customerId: 'c-1' });
      expect(alone.status, JSON.stringify(alone.body)).toBe(200);
      const aloneJson = JSON.stringify(alone.body.data.tree);
      expect(aloneJson).toContain('Customer c-1');
      expect(aloneJson).toContain('No panels');

      // Notes installed independently afterwards.
      const notes = await install(art['notes1']!);
      expect(notes.code, notes.text).toBe(0);
      const apps = await cli(['app', 'list']);
      expect(apps.body.data.apps.map((a: { appId: string }) => a.appId).sort()).toEqual([
        'crm',
        'notes',
      ]);

      // Records in BOTH databases.
      const owner = await ownerSession();
      await insertRow(owner, 'crm', 'crm.customers', 'tbl_customer', {
        fld_id: 'c-1',
        fld_name: 'Acme',
      });
      await insertRow(owner, 'notesapp', 'notesapp.notes', 'tbl_note', {
        fld_id: 'n-1',
        fld_customer: 'c-1',
        fld_body: 'call back',
      });

      // One composed page: host content + extension content, valid protocol tree.
      const composed = await preview({ customerId: 'c-1' });
      expect(composed.status, JSON.stringify(composed.body)).toBe(200);
      const tree = composed.body.data.tree;
      const json = JSON.stringify(tree);
      expect(json).toContain('Customer c-1');
      expect(json).toContain('CRM host content v1.0.0');
      expect(json, JSON.stringify(composed.body.data.isolated)).toContain('Notes for c-1 (v1.0.0)'); // extension saw the validated context
      expect(json).toContain('Add note'); // toolbar contribution
      expect(json).not.toContain('No panels'); // fallback replaced by the contribution
      expect(validateUiTree(tree).ok).toBe(true);
      // The extension reused host node ids ('root', 'title'): nothing collided.
      expect(composed.body.data.isolated).toEqual([]);

      // The slot inspector derives from the ACTIVE release.
      const live = contributionsOf(await info());
      expect(
        live
          .filter((c) => c.state === 'active')
          .map((c) => c.contributionId)
          .sort(),
      ).toEqual(['add', 'panel']);

      // Uninstall the extender.
      const gone = await cli(['app', 'uninstall', 'notes']);
      expect(gone.code, gone.text).toBe(0);

      const after = await preview({ customerId: 'c-1' });
      expect(after.status, JSON.stringify(after.body)).toBe(200);
      const afterJson = JSON.stringify(after.body.data.tree);
      expect(afterJson).toContain('Customer c-1'); // host UI intact
      expect(afterJson).toContain('CRM host content v1.0.0');
      expect(afterJson).toContain('No panels'); // fallback is back
      expect(afterJson).not.toContain('Notes for');
      expect(afterJson).not.toContain('Add note');
      expect(contributionsOf(await info())).toEqual([]);

      // Host records AND the extender's own data are retained (uninstall never deletes data).
      const customers = await queryRows(owner, 'crm', 'crm.customers', 'tbl_customer');
      expect(JSON.stringify(customers.body)).toContain('Acme');
      const noteRows = await queryRows(owner, 'notesapp', 'notesapp.notes', 'tbl_note');
      expect(JSON.stringify(noteRows.body)).toContain('call back');

      // Re-installing the extender restores the contribution (nothing was corrupted).
      const again = await install(art['notes1']!);
      expect(again.code, again.text).toBe(0);
      const back = JSON.stringify((await preview({ customerId: 'c-1' })).body.data.tree);
      expect(back).toContain('Notes for c-1');
    },
    T,
  );

  it(
    'v1 extension composes on a compatible v2 surface (minor, then adapted major); incompatible and required-slot removals are blocked before activation',
    async () => {
      // 1.1.0: additive slot → direct satisfaction, no adapter.
      const minor = await buildApp(
        'crm11',
        crmFiles({
          version: '1.1.0',
          ifaceVersion: '1.1.0',
          contextField: 'customerId',
          slots: ['toolbar', 'sidebar', 'footer'],
        }),
      );
      expect((await upgrade('crm', minor)).code).toBe(0);
      let c = contributionsOf(await info());
      expect(c.every((x) => x.state === 'active' && x.adaptedFrom === undefined)).toBe(true);

      // Removing the REQUIRED toolbar slot is rejected at planning, nothing activates.
      const noToolbar = await buildApp(
        'crm12',
        crmFiles({
          version: '1.2.0',
          ifaceVersion: '1.2.0',
          contextField: 'customerId',
          slots: ['sidebar', 'footer'],
        }),
      );
      const blockedSlot = await upgrade('crm', noToolbar, true);
      expect(blockedSlot.code).toBe(1);
      expect(blockedSlot.text).toMatch(/REQUIRED_SLOT_REMOVED|INTERFACE_INCOMPATIBLE/);

      // 2.0.0 WITHOUT an adapter would break the installed v1 extension → blocked.
      const v2plain = await buildApp(
        'crm2plain',
        crmFiles({
          version: '2.0.0',
          ifaceVersion: '2.0.0',
          contextField: 'accountId',
          slots: ['toolbar', 'sidebar', 'footer'],
        }),
      );
      const blocked = await upgrade('crm', v2plain, true);
      expect(blocked.code).toBe(1);
      expect(blocked.text).toMatch(/INTERFACE_INCOMPATIBLE/);
      expect(blocked.text).toMatch(/notes/);
      // The active release is unchanged by the rejected plans.
      expect(
        (await cli(['app', 'list'])).body.data.apps.find(
          (a: { appId: string }) => a.appId === 'crm',
        ).version,
      ).toBe('1.1.0');

      // 2.0.0 WITH a declared adapter (context rename accountId→customerId): v1 notes keeps working,
      // and receives the context in the shape it was written for.
      const v2 = await buildApp(
        'crm2',
        crmFiles({
          // Artifact 2.0.1 implements interface contract 2.0.0 (the rejected plan above already
          // published artifact crm@2.0.0, which is immutable).
          version: '2.0.1',
          ifaceVersion: '2.0.0',
          contextField: 'accountId',
          slots: ['toolbar', 'sidebar', 'footer'],
          adapters: `[{ from: '^1.0.0', context: { rename: { accountId: 'customerId' } } }]`,
        }),
      );
      const up = await upgrade('crm', v2);
      expect(up.code, up.text).toBe(0);
      c = contributionsOf(await info());
      expect(c.every((x) => x.state === 'active' && x.adaptedFrom === '^1.0.0')).toBe(true);

      const composed = await preview({ accountId: 'c-9' });
      expect(composed.status, JSON.stringify(composed.body)).toBe(200);
      const json = JSON.stringify(composed.body.data.tree);
      expect(json).toContain('CRM host content v2.0.1');
      expect(json).toContain('Notes for c-9 (v1.0.0)'); // v1 extension, adapted context
      expect(json).not.toContain('NO-CONTEXT');
    },
    T,
  );

  it(
    'owner visibility / order / role configuration; alternate implementations are owner-selected',
    async () => {
      const toggle = (body: Record<string, unknown>) =>
        admin('POST', '/_admin/interfaces/contribution', {
          appId: 'notes',
          extensionId: 'notes.profile',
          contributionId: 'panel',
          enabled: true,
          ...body,
        });

      const off = await toggle({ enabled: false });
      expect(off.status).toBe(200);
      expect(off.body.data.contribution.state).toBe('disabled-by-owner');
      expect(JSON.stringify((await preview({ accountId: 'c-9' })).body.data.tree)).not.toContain(
        'Notes for',
      );

      await toggle({ enabled: true });
      expect(JSON.stringify((await preview({ accountId: 'c-9' })).body.data.tree)).toContain(
        'Notes for c-9',
      );

      // Order override.
      const ordered = await toggle({ order: 900 });
      expect(ordered.body.data.contribution.order).toBe(900);
      await toggle({ order: null });

      // Default deny: a member cannot even open the composition surface until granted.
      const member = await personaSession('member');
      const memberPreview = () =>
        httpCall(runner.port, 'POST', '/api/interfaces/preview', {
          headers: member.headers,
          body: { interfaceId: 'crm.customer.profile', context: { accountId: 'c-9' } },
        });
      expect((await memberPreview()).status).toBe(403);
      for (const resource of ['workspace/interfaces', 'interface/*']) {
        const granted = await cli([
          'grant',
          'add',
          '--role',
          'member',
          '--resource',
          resource,
          '--ops',
          'read',
        ]);
        expect(granted.code, granted.text).toBe(0);
      }

      // Role restriction: only owners see the panel; the member gets the page without it.
      await toggle({ roles: ['owner'] });
      const asMember = await memberPreview();
      expect(asMember.status, JSON.stringify(asMember.body)).toBe(200);
      const memberJson = JSON.stringify(asMember.body.data.tree);
      expect(memberJson).toContain('Customer c-9');
      expect(memberJson).not.toContain('Notes for');
      expect(JSON.stringify((await preview({ accountId: 'c-9' })).body.data.tree)).toContain(
        'Notes for c-9',
      );
      // Clearing the restriction shows it to the member too (policy still allows it).
      await toggle({ roles: null });
      expect(JSON.stringify((await memberPreview()).body.data.tree)).toContain('Notes for c-9');

      // Members cannot change owner configuration (default deny).
      const memberToggle = await httpCall(runner.port, 'POST', '/api/interfaces/contribution', {
        headers: member.headers,
        body: {
          appId: 'notes',
          extensionId: 'notes.profile',
          contributionId: 'panel',
          enabled: false,
        },
      });
      expect(memberToggle.status).toBe(403);
      expect(contributionsOf(await info()).find((x) => x.contributionId === 'panel')?.state).toBe(
        'active',
      );

      // Alternate implementation: an independent app implements the same interface; the owner selects it.
      const alt = await buildApp('crmalt', altFiles());
      const altInstall = await install(alt);
      expect(altInstall.code, altInstall.text).toBe(0);
      const detail = await info();
      const impls = detail.body.data.implementations as Array<{
        appId: string;
        viewId: string;
        compatible: boolean;
      }>;
      expect(
        impls
          .filter((i) => i.compatible)
          .map((i) => `${i.appId}/${i.viewId}`)
          .sort(),
      ).toEqual(['crm-alt/alt.customer.page', 'crm/crm.customer.page']);
      // Selecting something that is not an implementation is refused.
      const bogus = await admin('POST', '/_admin/interfaces/select', {
        interfaceId: 'crm.customer.profile',
        appId: 'notes',
        viewId: 'notes.panel',
      });
      expect(bogus.status).toBe(422);
      const chosen = await admin('POST', '/_admin/interfaces/select', {
        interfaceId: 'crm.customer.profile',
        appId: 'crm-alt',
        viewId: 'alt.customer.page',
      });
      expect(chosen.status).toBe(200);
      const viaAlt = JSON.stringify((await preview({ accountId: 'c-9' })).body.data.tree);
      expect(viaAlt).toContain('ALT customer c-9');
      expect(viaAlt).not.toContain('CRM host content');
      expect(viaAlt).toContain('Notes for c-9'); // the same extension composes into the alternate page
      await admin('POST', '/_admin/interfaces/select', {
        interfaceId: 'crm.customer.profile',
        appId: 'crm',
        viewId: 'crm.customer.page',
      });
      expect(JSON.stringify((await preview({ accountId: 'c-9' })).body.data.tree)).toContain(
        'CRM host content',
      );
    },
    T,
  );

  it(
    'bounded layout and error isolation: crashing, id-colliding and out-of-contract contributions never take down the host page',
    async () => {
      // Upgrade notes to a build with extra hostile contributions (same interface range).
      const hostile = await buildApp(
        'noteshostile',
        notesFiles({ version: '1.1.0', range: '^1.0.0', hostile: true }),
      );
      const up = await upgrade('notes', hostile);
      expect(up.code, up.text).toBe(0);

      const res = await preview({ accountId: 'c-9' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const tree = res.body.data.tree;
      const json = JSON.stringify(tree);
      // Host + the well-behaved contributions are intact.
      expect(json).toContain('Customer c-9');
      expect(json).toContain('Notes for c-9 (v1.1.0)');
      expect(json).toContain('Add note');
      // The crashing and the out-of-contract contributions are isolated and reported.
      const isolated = res.body.data.isolated as Array<{
        key: string;
        slotId: string;
        reason: string;
      }>;
      const keys = isolated.map((i) => i.key).join(' ');
      expect(keys).toMatch(/broken/);
      expect(keys).toMatch(/bad-toolbar/);
      expect(json).not.toContain('not allowed in a toolbar');
      expect(json).not.toContain('extension exploded'); // no raw child error text leaks into the page
      expect(validateUiTree(tree).ok).toBe(true);

      // The slot inspector shows the same contributions.
      const ids = contributionsOf(await info())
        .map((x) => x.contributionId)
        .sort();
      expect(ids).toEqual(['add', 'bad-toolbar', 'broken', 'panel']);
    },
    T,
  );

  it('no app JavaScript reaches the shell origin; preview responses are protocol data only', async () => {
    const res = await preview({ accountId: 'c-9' });
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/<script|javascript:|dangerouslySetInnerHTML|onclick=/i);
    const shellIndex = await httpCall(runner.port, 'GET', '/');
    expect(JSON.stringify(shellIndex.body)).not.toContain('Notes for');
  });
});
