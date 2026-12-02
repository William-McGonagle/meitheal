import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { validateManifest } from '@meitheal/manifest';
import {
  approveTrust,
  compileApp,
  extractManifest,
  generateProjectTypes,
  resolveProject,
  type ExtractManifestResult,
} from '../src/index.js';
import { makeTempProject, scaffoldMinimalApp } from './helpers.js';

function put(dir: string, rel: string, text: string): void {
  const abs = join(dir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, 'utf8');
}

const FN = (opts: {
  id: string;
  header?: string;
  grants?: string;
  requires?: string;
  name?: string;
  result?: string;
}): string => `${opts.header ?? ''}
import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
export const ${opts.name ?? 'fn'} = defineFunction({
  id: '${opts.id}',
  version: '1.0.0',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  access: { grants: ${opts.grants ?? '[]'} },
  requires: ${opts.requires ?? '[]'},
  handler: () => ({ ok: ${opts.result ?? 'true'} }),
});
`;

async function extract(dir: string): Promise<ExtractManifestResult> {
  const project = resolveProject(dir);
  const trust = await approveTrust({ projectDir: dir, reason: 'discovery test' });
  return extractManifest(project, { trusted: trust, timeoutMs: 60_000 });
}

function scaffoldDiscoveryApp(dir: string): void {
  scaffoldMinimalApp(dir);
  put(dir, 'functions/ping.ts', FN({ id: 'pub.ping', header: '"use no-auth";', name: 'ping' }));
  put(
    dir,
    'functions/list-notes.ts',
    FN({
      id: 'notes.list',
      header: "'use api-key';",
      name: 'listNotes',
      grants: "[{ resource: 'db/notes/table/tbl_note', operations: ['read'] }]",
      requires: "[{ id: 'db' }]",
    }),
  );
  put(
    dir,
    'api/v1/notes/route.ts',
    `export const metadata = { id: 'notes.http', version: '1.2.0' };
export async function GET() { return new Response('list'); }
export async function POST() { return new Response('create'); }
`,
  );
  put(
    dir,
    'api/v1/health/route.ts',
    `"use no-auth";
export const metadata = { id: 'health.http' };
export const GET = () => new Response('ok');
`,
  );
  put(
    dir,
    'interfaces/notes-surface.ts',
    `import { defineInterface } from '@meitheal/manifest';
export const notesSurface = defineInterface({
  id: 'notes.surface',
  version: '1.0.0',
  kind: 'function-set',
  functions: [{ id: 'notes.list', versionRange: '^1.0.0' }],
});
`,
  );
  put(
    dir,
    'schemas/audit.ts',
    `import { defineSchema, table, t } from '@meitheal/schema';
export const audit = defineSchema({
  id: 'audit.schema',
  version: '1.0.0',
  tables: {
    audit: table('audit', {
      id: 'tbl_audit',
      primaryKey: ['fld_id'],
      fields: { id: t.uuid({ id: 'fld_id' }).unique().default('uuid') },
    }),
  },
});
`,
  );
}

describe('extractManifest with file-discovered definitions (ADR-0013)', () => {
  it('merges discovered schemas/functions/interfaces/httpRoutes and derives grants', async () => {
    const dir = makeTempProject('disc-extract');
    scaffoldDiscoveryApp(dir);
    const result = await extract(dir);
    const m = result.manifest;

    // functions: explicit app.ts + 2 discovered
    expect(m.provides.functions.map((f) => f.id)).toEqual([
      'notes.create',
      'notes.list',
      'pub.ping',
    ]);
    const byId = Object.fromEntries(m.provides.functions.map((f) => [f.id, f]));
    expect(byId['pub.ping']?.authMode).toBe('none');
    expect(byId['notes.list']?.authMode).toBe('api-key');
    expect(byId['notes.create']).not.toHaveProperty('authMode');

    expect(m.provides.schemas.map((s) => s.id)).toEqual(['audit.schema', 'notes.schema']);
    expect(m.provides.interfaces.map((i) => i.id)).toEqual(['notes.surface']);
    expect(result.schemas.map((s) => s.id).sort()).toEqual(['audit.schema', 'notes.schema']);

    // API routes
    expect(m.httpRoutes).toEqual([
      {
        id: 'health.http',
        version: '1.0.0',
        path: '/v1/health',
        methods: ['GET'],
        authMode: 'none',
        relPath: 'api/v1/health/route.ts',
      },
      {
        id: 'notes.http',
        version: '1.2.0',
        path: '/v1/notes',
        methods: ['GET', 'POST'],
        authMode: 'api-key',
        relPath: 'api/v1/notes/route.ts',
      },
    ]);

    // derived grants: explicit table grant kept; invoke per function
    const resources = m.grants.map((g) => g.resource);
    expect(resources).toContain('db/notes/table/tbl_note');
    for (const id of ['notes.create', 'notes.list', 'pub.ping']) {
      expect(m.grants).toContainEqual({ resource: `function/${id}`, operations: ['invoke'] });
    }
    // explicit app.ts grant ['create','read'] preserved
    expect(m.grants.find((g) => g.resource === 'db/notes/table/tbl_note')?.operations).toEqual([
      'create',
      'read',
    ]);

    expect(validateManifest(m).ok).toBe(true);
    // No handlers leak
    expect(JSON.stringify(m)).not.toContain('"handler"');
    // identical to explicit entries ⇒ no override warning
    expect(result.diagnostics.filter((d) => d.code === 'DISCOVERED_DEF_OVERRIDE')).toEqual([]);
  }, 90_000);

  it('derives function grants even when app.ts declares no grants', async () => {
    const dir = makeTempProject('disc-grants-only');
    scaffoldMinimalApp(dir);
    // Drop explicit app-level grants; the explicit function still needs db create.
    put(
      dir,
      'app.ts',
      `import { defineApp } from '@meitheal/manifest';
export const app = defineApp({
  id: 'no-grants',
  name: 'No grants',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
    );
    put(
      dir,
      'functions/create.ts',
      FN({
        id: 'notes.create',
        grants: "[{ resource: 'db/notes/table/tbl_note', operations: ['create'] }]",
        requires: "[{ id: 'db' }]",
      }),
    );
    const { manifest } = await extract(dir);
    expect(manifest.grants).toEqual([
      { resource: 'db/notes/table/tbl_note', operations: ['create'] },
      { resource: 'function/notes.create', operations: ['invoke'] },
    ]);
  }, 90_000);

  it('warns when a discovered function overrides a different explicit app.ts entry', async () => {
    const dir = makeTempProject('disc-override');
    scaffoldMinimalApp(dir);
    put(
      dir,
      'functions/create-note.ts',
      FN({
        id: 'notes.create',
        grants: "[{ resource: 'db/notes/table/tbl_note', operations: ['create'] }]",
        requires: "[{ id: 'db' }]",
      }),
    );
    const result = await extract(dir);
    const warnings = result.diagnostics.filter((d) => d.code === 'DISCOVERED_DEF_OVERRIDE');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ severity: 'warning', file: 'functions/create-note.ts' });
    // file-discovered wins (output schema differs from explicit one)
    const fn = result.manifest.provides.functions.find((f) => f.id === 'notes.create');
    expect(JSON.stringify(fn?.outputSchema)).toContain('ok');
  }, 90_000);

  it('rejects discovered functions requiring undeclared capabilities', async () => {
    const dir = makeTempProject('disc-cap');
    scaffoldMinimalApp(dir);
    put(dir, 'functions/needs-auth.ts', FN({ id: 'x.needs', requires: "[{ id: 'auth' }]" }));
    await expect(extract(dir)).rejects.toMatchObject({
      diagnostics: [expect.objectContaining({ code: 'FUNCTION_CAPABILITY_UNDECLARED' })],
    });
  }, 90_000);

  it('rejects discovered interfaces referencing unknown functions', async () => {
    const dir = makeTempProject('disc-iface');
    scaffoldMinimalApp(dir);
    put(
      dir,
      'interfaces/bad.ts',
      `import { defineInterface } from '@meitheal/manifest';
export const bad = defineInterface({
  id: 'bad.surface', version: '1.0.0', kind: 'function-set',
  functions: [{ id: 'nope.missing', versionRange: '^1.0.0' }],
});
`,
    );
    await expect(extract(dir)).rejects.toMatchObject({
      diagnostics: [expect.objectContaining({ code: 'INTERFACE_FUNCTION_MISSING' })],
    });
  }, 90_000);

  it('derives interface read grants and view authMode for file pages', async () => {
    const dir = makeTempProject('disc-pages');
    scaffoldMinimalApp(dir);
    put(
      dir,
      'routes/landing/page.tsx',
      `"use no-auth";
export const metadata = { id: 'landing', title: 'Landing' };
export default function Page() { return null; }
`,
    );
    put(
      dir,
      'routes/home/page.tsx',
      `export const metadata = { id: 'home', title: 'Home' };
export default function Page() { return null; }
`,
    );
    const { manifest } = await extract(dir);
    const views = Object.fromEntries((manifest.views ?? []).map((v) => [v.id, v]));
    expect(views['landing']?.authMode).toBe('none');
    expect(views['home']).not.toHaveProperty('authMode');
    expect(manifest.grants).toContainEqual({ resource: 'interface/landing', operations: ['read'] });
    expect(manifest.grants).toContainEqual({ resource: 'interface/home', operations: ['read'] });
  }, 90_000);

  it('rejects "use api-key" on pages with CAPABILITY_UNAVAILABLE', async () => {
    const dir = makeTempProject('disc-page-apikey');
    scaffoldMinimalApp(dir);
    put(
      dir,
      'routes/x/page.tsx',
      `"use api-key";
export const metadata = { id: 'x', title: 'X' };
export default function Page() { return null; }
`,
    );
    await expect(extract(dir)).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  }, 90_000);
});

describe('compileApp with synthesized backend (ADR-0013)', () => {
  async function compileFixture(
    name: string,
    opts: { removeBackend?: boolean; backendText?: string } = {},
  ) {
    const dir = makeTempProject(name);
    scaffoldDiscoveryApp(dir);
    if (opts.backendText !== undefined) put(dir, 'backend.ts', opts.backendText);
    const project = resolveProject(dir);
    const extracted = await extract(dir);
    await generateProjectTypes(project, {
      manifest: extracted.manifest,
      schemas: extracted.schemas,
    });
    if (opts.removeBackend === true) rmSync(join(dir, 'backend.ts'));
    const result = await compileApp(project, {
      manifest: extracted.manifest,
      schemas: extracted.schemas,
      skipTypecheck: true,
      skipGeneratedCheck: true,
    });
    const mod = (await import(`${pathToFileURL(result.backend.path).href}?t=${Date.now()}`)) as {
      handlers: Record<string, (ctx: unknown, input: unknown) => unknown>;
      httpRoutes: Record<string, () => Promise<Response>>;
      views?: Record<string, unknown>;
      createViewSession?: unknown;
      default: { handlers: unknown; httpRoutes: unknown };
    };
    return { result, mod };
  }

  it('collects co-located function handlers, API routes and explicit backend handlers', async () => {
    const { result, mod } = await compileFixture('disc-compile', {
      backendText: `export const handlers = {
  'legacy.only': () => ({ legacy: true }),
  'pub.ping': () => ({ ok: 'from-backend' }),
};
`,
    });
    expect(result.ok).toBe(true);
    expect(Object.keys(mod.handlers).sort()).toEqual(['legacy.only', 'notes.list', 'pub.ping']);
    // explicit backend.ts handler wins over the co-located definition for the same id
    expect(mod.handlers['pub.ping']!({}, {})).toEqual({ ok: 'from-backend' });
    // co-located handler is used when backend.ts has none
    expect(mod.handlers['notes.list']!({}, {})).toEqual({ ok: true });
    expect(mod.handlers['legacy.only']!({}, {})).toEqual({ legacy: true });
    expect(Object.keys(mod.httpRoutes).sort()).toEqual([
      'GET /v1/health',
      'GET /v1/notes',
      'POST /v1/notes',
    ]);
    const res = await mod.httpRoutes['POST /v1/notes']!();
    expect(await res.text()).toBe('create');
    expect(mod.default.handlers).toBe(mod.handlers);
    // Protocol UI exports are omitted unless the app backend provides them.
    expect(mod.views).toBeUndefined();
    expect(mod.createViewSession).toBeUndefined();
  }, 120_000);

  it('synthesizes without importing backend.ts when it is missing', async () => {
    const { mod } = await compileFixture('disc-compile-nobackend', { removeBackend: true });
    expect(Object.keys(mod.handlers).sort()).toEqual(['notes.list', 'pub.ping']);
    expect(Object.keys(mod.httpRoutes)).toHaveLength(3);
  }, 120_000);
});
