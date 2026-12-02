import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildManifest,
  buildProvidesFromDefinitions,
  defineApp,
  defineFunction,
  deriveRequestedGrants,
  parseManifestGrants,
  unionGrants,
  validateManifest,
  type ManifestGrantRequest,
} from '../src/index.js';
import { sampleFunction } from './helpers.js';

const TABLE_CREATE: ManifestGrantRequest = {
  resource: 'db/notes/table/tbl_note',
  operations: ['create'],
};

describe('unionGrants', () => {
  it('merges operations for the same resource and keeps order', () => {
    const out = unionGrants(
      [TABLE_CREATE, { resource: 'function/a.b', operations: ['invoke'] }],
      [{ resource: 'db/notes/table/tbl_note', operations: ['read', 'create'] }],
    );
    expect(out).toEqual([
      { resource: 'db/notes/table/tbl_note', operations: ['create', 'read'] },
      { resource: 'function/a.b', operations: ['invoke'] },
    ]);
  });

  it('does not merge grants with different field allow-lists', () => {
    const out = unionGrants(
      [{ resource: 'db/notes/table/tbl_note', operations: ['read'], fields: ['fld_a'] }],
      [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
      [{ resource: 'db/notes/table/tbl_note', operations: ['update'], fields: ['fld_a'] }],
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ fields: ['fld_a'], operations: ['read', 'update'] });
  });

  it('returns the same entry objects when nothing needs merging and tolerates undefined', () => {
    const out = unionGrants(undefined, [TABLE_CREATE], []);
    expect(out[0]).toBe(TABLE_CREATE);
  });
});

describe('deriveRequestedGrants', () => {
  it('unions function access, function invoke, view read and explicit grants', () => {
    const grants = deriveRequestedGrants({
      functionGrants: [TABLE_CREATE, { resource: 'db/notes/table/tbl_note', operations: ['read'] }],
      functionIds: ['notes.create', 'notes.list', 'notes.create'],
      viewIds: ['notes.page', 'notes.page'],
      existing: [{ resource: 'workspace/logs', operations: ['read'] }],
    });
    expect(grants).toEqual([
      { resource: 'workspace/logs', operations: ['read'] },
      { resource: 'db/notes/table/tbl_note', operations: ['create', 'read'] },
      { resource: 'function/notes.create', operations: ['invoke'] },
      { resource: 'function/notes.list', operations: ['invoke'] },
      { resource: 'interface/notes.page', operations: ['read'] },
    ]);
  });

  it('is deterministic regardless of function/view id input order', () => {
    const a = deriveRequestedGrants({
      functionGrants: [],
      functionIds: ['b.fn', 'a.fn'],
      viewIds: ['z.v', 'a.v'],
    });
    const b = deriveRequestedGrants({
      functionGrants: [],
      functionIds: ['a.fn', 'b.fn'],
      viewIds: ['a.v', 'z.v'],
    });
    expect(a).toEqual(b);
  });

  it('produces grants accepted by the manifest grant parser', () => {
    const grants = deriveRequestedGrants({
      functionGrants: [TABLE_CREATE],
      functionIds: ['notes.create'],
      viewIds: ['notes.page'],
    });
    expect(() => parseManifestGrants(grants, 'grants')).not.toThrow();
  });

  it('preserves explicit grants when there are no functions or views', () => {
    const existing = [TABLE_CREATE];
    expect(
      deriveRequestedGrants({ functionGrants: [], functionIds: [], viewIds: [], existing }),
    ).toEqual(existing);
  });
});

describe('buildManifest grant derivation', () => {
  it('derives grants when app.grants is empty and clears FUNCTION_GRANT_UNCOVERED', async () => {
    const app = defineApp({
      id: 'derive.app',
      name: 'Derive',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [{ id: 'db' }],
      functions: [sampleFunction()],
      views: [{ id: 'notes.page', title: 'Notes' }],
      entryPoints: { backend: 'backend.ts' },
    });
    const { manifest, diagnostics } = await buildManifest(app);
    expect(diagnostics.filter((d) => d.code === 'FUNCTION_GRANT_UNCOVERED')).toEqual([]);
    const resources = manifest.grants.map((g) => g.resource);
    expect(resources).toContain('db/notes/table/tbl_note');
    expect(resources).toContain('function/notes.create');
    expect(resources).toContain('interface/notes.page');
    expect(validateManifest(manifest).ok).toBe(true);
  });

  it('keeps explicit app grants unchanged when they already cover everything', async () => {
    const app = defineApp({
      id: 'explicit.app',
      name: 'Explicit',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [{ id: 'db' }],
      functions: [sampleFunction()],
      grants: [{ resource: 'workspace/logs', operations: ['read'] }],
      entryPoints: { backend: 'backend.ts' },
    });
    const { manifest } = await buildManifest(app);
    expect(manifest.grants[0]).toEqual({ resource: 'workspace/logs', operations: ['read'] });
  });
});

describe('function auth mode', () => {
  const base = {
    id: 'pub.ping',
    version: '1.0.0',
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
    access: { grants: [] },
    handler: () => ({ ok: true }),
  };

  it('omits authMode for default/session and persists non-default modes', async () => {
    const session = defineFunction({ ...base, id: 'pub.session', auth: 'session' });
    const none = defineFunction({ ...base, id: 'pub.none', auth: 'none' });
    const key = defineFunction({ ...base, id: 'pub.key', auth: 'api-key' });
    const plain = defineFunction(base);
    const provides = await buildProvidesFromDefinitions({
      functions: [session, none, key, plain],
    });
    const byId = new Map(provides.functions.map((f) => [f.id, f]));
    expect(byId.get('pub.session')).not.toHaveProperty('authMode');
    expect(byId.get('pub.ping')).not.toHaveProperty('authMode');
    expect(byId.get('pub.none')?.authMode).toBe('none');
    expect(byId.get('pub.key')?.authMode).toBe('api-key');
  });

  it('rejects unknown auth modes at authoring time', () => {
    expect(() => defineFunction({ ...base, auth: 'cookie' as never })).toThrow(/auth must be/);
  });

  it('validateManifest accepts authMode and rejects unknown values', async () => {
    const app = defineApp({
      id: 'auth.app',
      name: 'Auth',
      version: '1.0.0',
      sdk: '^0.0.0',
      functions: [defineFunction({ ...base, auth: 'none' })],
      entryPoints: { backend: 'backend.ts' },
    });
    const { manifest } = await buildManifest(app);
    expect(validateManifest(manifest).ok).toBe(true);
    const bad = JSON.parse(JSON.stringify(manifest)) as {
      provides: { functions: { authMode?: string }[] };
    };
    bad.provides.functions[0]!.authMode = 'cookie';
    expect(validateManifest(bad).ok).toBe(false);
  });
});

describe('manifest view authMode + httpRoutes validation', () => {
  async function baseManifest() {
    const app = defineApp({
      id: 'v.app',
      name: 'V',
      version: '1.0.0',
      sdk: '^0.0.0',
      views: [{ id: 'landing', title: 'Landing', authMode: 'none' }],
      entryPoints: { backend: 'backend.ts' },
    });
    return (await buildManifest(app)).manifest;
  }

  it('round-trips view authMode', async () => {
    const m = await baseManifest();
    expect(m.views?.[0]?.authMode).toBe('none');
    expect(validateManifest(m).ok).toBe(true);
  });

  it('accepts a valid httpRoutes entry and rejects bad path / duplicate ids / methods', async () => {
    const m = await baseManifest();
    const route = {
      id: 'customers.list',
      version: '1.0.0',
      path: '/v1/customers/:customerId',
      methods: ['GET', 'POST'],
      authMode: 'api-key',
      relPath: 'api/v1/customers/[customerId]/route.ts',
    };
    expect(validateManifest({ ...m, httpRoutes: [route] }).ok).toBe(true);
    expect(validateManifest({ ...m, httpRoutes: [{ ...route, path: 'no-slash' }] }).ok).toBe(false);
    expect(validateManifest({ ...m, httpRoutes: [{ ...route, path: '/UPPER' }] }).ok).toBe(false);
    expect(validateManifest({ ...m, httpRoutes: [{ ...route, methods: ['TRACE'] }] }).ok).toBe(
      false,
    );
    expect(validateManifest({ ...m, httpRoutes: [{ ...route, methods: ['GET', 'GET'] }] }).ok).toBe(
      false,
    );
    expect(validateManifest({ ...m, httpRoutes: [route, route] }).ok).toBe(false);
    expect(validateManifest({ ...m, httpRoutes: [{ ...route, relPath: '../x' }] }).ok).toBe(false);
    expect(validateManifest({ ...m, httpRoutes: [{ ...route, handler: 'x' }] }).ok).toBe(false);
  });
});
