import { describe, expect, it } from 'vitest';
import { resolveInstall } from '../src/index.js';
import {
  DIGEST_A,
  DIGEST_B,
  availableFromManifests,
  baseWorkspace,
  buildCrmManifest,
  buildNotesManifest,
  emptyAvailable,
} from './helpers.js';

describe('resolveInstall — happy path', () => {
  it('resolves sdk and capabilities for a self-contained app', async () => {
    const manifest = await buildNotesManifest();
    const result = resolveInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: availableFromManifests([{ manifest, digest: DIGEST_A }]),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    expect(result.resolved.some((r) => r.kind === 'sdk' && r.version === '0.0.0')).toBe(true);
    expect(
      result.resolved
        .filter((r) => r.kind === 'capability')
        .map((r) => r.id)
        .sort(),
    ).toEqual(['auth', 'db']);
  });

  it('is deterministic for equal inputs', async () => {
    const manifest = await buildNotesManifest();
    const input = {
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: availableFromManifests([{ manifest, digest: DIGEST_A }]),
      workspace: baseWorkspace(),
    };
    const a = resolveInstall(input);
    const b = resolveInstall(input);
    expect(a).toEqual(b);
  });

  it('resolves schema ranges to the highest matching exact version', async () => {
    const notes = await buildNotesManifest({
      dependencies: {
        schemas: [{ id: 'shared.schema', range: '^1.0.0' }],
      },
    });
    const available = emptyAvailable();
    const result = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [],
      available: {
        ...available,
        schemas: [
          { id: 'shared.schema', version: '1.0.0', digest: DIGEST_A },
          { id: 'shared.schema', version: '1.2.0', digest: DIGEST_B },
          { id: 'shared.schema', version: '2.0.0', digest: DIGEST_A },
        ],
      },
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    const schema = result.resolved.find((r) => r.kind === 'schema' && r.id === 'shared.schema');
    expect(schema?.version).toBe('1.2.0');
  });

  it('allows multiple distinct schema contract ids at once', async () => {
    const notes = await buildNotesManifest({
      dependencies: {
        schemas: [
          { id: 'shared.a', range: '1.0.0' },
          { id: 'shared.b', range: '2.0.0' },
        ],
      },
    });
    const result = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [],
      available: {
        ...emptyAvailable(),
        schemas: [
          { id: 'shared.a', version: '1.0.0' },
          { id: 'shared.b', version: '2.0.0' },
        ],
      },
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    expect(result.resolved.filter((r) => r.kind === 'schema')).toHaveLength(2);
  });
});

describe('resolveInstall — missing / incompatible', () => {
  it('reports MISSING_DEPENDENCY for absent schema', async () => {
    const notes = await buildNotesManifest({
      dependencies: { schemas: [{ id: 'missing.schema', range: '^1.0.0' }] },
    });
    const result = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'MISSING_DEPENDENCY')).toBe(true);
  });

  it('reports INCOMPATIBLE_RANGE when no version matches', async () => {
    const notes = await buildNotesManifest({
      dependencies: { schemas: [{ id: 'shared.schema', range: '^2.0.0' }] },
    });
    const result = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [],
      available: {
        ...emptyAvailable(),
        schemas: [{ id: 'shared.schema', version: '1.0.0' }],
      },
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'INCOMPATIBLE_RANGE')).toBe(true);
  });

  it('warns but does not fail on missing optional dependency', async () => {
    const notes = await buildNotesManifest({
      dependencies: {
        schemas: [{ id: 'optional.schema', range: '^1.0.0', optional: true }],
      },
    });
    const result = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    expect(
      result.diagnostics.some((d) => d.code === 'MISSING_DEPENDENCY' && d.severity === 'warning'),
    ).toBe(true);
  });

  it('reports MISSING_DEPENDENCY for function/event/interface', async () => {
    const notes = await buildNotesManifest({
      dependencies: {
        functions: [{ id: 'other.fn', range: '^1.0.0' }],
        events: [{ id: 'other.evt', range: '^1.0.0' }],
        interfaces: [{ id: 'other.iface', range: '^1.0.0' }],
      },
    });
    const result = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
    const codes = result.diagnostics.filter((d) => d.code === 'MISSING_DEPENDENCY');
    expect(codes.length).toBeGreaterThanOrEqual(3);
  });
});

describe('resolveInstall — SDK and capabilities', () => {
  it('fails when SDK range is not satisfied', async () => {
    const notes = await buildNotesManifest({ sdk: '^1.0.0' });
    const result = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace({ sdkVersion: '0.0.0' }),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'SDK_RANGE_UNSATISFIED')).toBe(true);
  });

  it('fails with CAPABILITY_UNAVAILABLE for missing runtime capability', async () => {
    const m = await buildNotesManifest({
      requires: [{ id: 'db' }, { id: 'auth' }, { id: 'http-outbound' }],
    });
    const result = resolveInstall({
      candidate: m,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'CAPABILITY_UNAVAILABLE')).toBe(true);
  });

  it('fails when capability is present but unavailable', async () => {
    const m = await buildNotesManifest();
    const result = resolveInstall({
      candidate: m,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace({
        runtimeCapabilities: [
          { id: 'db', status: 'unavailable' },
          { id: 'auth', status: 'available', protocolVersion: '1.0.0' },
        ],
      }),
    });
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some(
        (d) => d.code === 'CAPABILITY_UNAVAILABLE' && d.details?.capability === 'db',
      ),
    ).toBe(true);
  });

  it('fails when capability protocol is below minProtocol', async () => {
    const m = await buildNotesManifest({
      requires: [{ id: 'db', minProtocol: '2.0.0' }, { id: 'auth' }],
    });
    const result = resolveInstall({
      candidate: m,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'CAPABILITY_UNAVAILABLE')).toBe(true);
  });
});

describe('resolveInstall — conflicts and cycles', () => {
  it('detects route conflicts on function ids', async () => {
    const notes = await buildNotesManifest();
    const crm = await buildCrmManifest({
      functions: [
        // conflict: same function id as notes
      ],
    });
    // Build a crm that provides notes.create
    const { defineFunction, defineApp, buildManifest } = await import('@meitheal/manifest');
    const { z } = await import('zod');
    const conflictFn = defineFunction({
      id: 'notes.create',
      version: '1.0.0',
      input: z.object({}),
      output: z.object({}),
      access: { grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['read'] }] },
      requires: [{ id: 'db' }],
      handler: async () => ({}),
    });
    const conflictApp = defineApp({
      id: 'crm',
      name: 'CRM',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [{ id: 'db' }, { id: 'auth' }],
      functions: [conflictFn],
      grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['read'] }],
      entryPoints: { backend: 'src/index.ts' },
    });
    const { manifest: conflictManifest } = await buildManifest(conflictApp);
    const result = resolveInstall({
      candidate: conflictManifest,
      artifactDigest: DIGEST_B,
      installed: [
        {
          appId: notes.id,
          version: notes.version,
          artifactDigest: DIGEST_A,
          manifest: notes,
          grants: [...notes.grants],
          installationId: 'ins_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          status: 'active',
        },
      ],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'ROUTE_CONFLICT')).toBe(true);
    void crm;
  });

  it('detects app dependency cycles and reports the path', async () => {
    const { defineFunction, defineApp, buildManifest } = await import('@meitheal/manifest');
    const { z } = await import('zod');
    const mk = async (id: string, dep: string) => {
      const fn = defineFunction({
        id: `${id}.fn`,
        version: '1.0.0',
        input: z.object({}),
        output: z.object({}),
        access: { grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }] },
        requires: [{ id: 'db' }],
        handler: async () => ({}),
      });
      const app = defineApp({
        id,
        name: id,
        version: '1.0.0',
        sdk: '^0.0.0',
        requires: [{ id: 'db' }, { id: 'auth' }],
        functions: [fn],
        grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
        dependencies: { apps: [{ id: dep, range: '^1.0.0' }] },
        entryPoints: { backend: 'src/index.ts' },
      });
      return (await buildManifest(app)).manifest;
    };
    const a = await mk('app-a', 'app-b');
    const b = await mk('app-b', 'app-a');
    const result = resolveInstall({
      candidate: a,
      artifactDigest: DIGEST_A,
      installed: [],
      available: availableFromManifests([
        { manifest: a, digest: DIGEST_A },
        { manifest: b, digest: DIGEST_B },
      ]),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
    const cycle = result.diagnostics.find((d) => d.code === 'DEPENDENCY_CYCLE');
    expect(cycle).toBeDefined();
    expect(JSON.stringify(cycle?.details?.cycle)).toContain('app-a');
    expect(JSON.stringify(cycle?.details?.cycle)).toContain('app-b');
  });

  it('resolves diamond app dependencies when ranges agree', async () => {
    const { defineFunction, defineApp, buildManifest } = await import('@meitheal/manifest');
    const { z } = await import('zod');
    const leafFn = defineFunction({
      id: 'leaf.fn',
      version: '1.0.0',
      input: z.object({}),
      output: z.object({}),
      access: { grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }] },
      requires: [{ id: 'db' }],
      handler: async () => ({}),
    });
    const leafApp = defineApp({
      id: 'leaf',
      name: 'Leaf',
      version: '1.1.0',
      sdk: '^0.0.0',
      requires: [{ id: 'db' }, { id: 'auth' }],
      functions: [leafFn],
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
      entryPoints: { backend: 'src/index.ts' },
    });
    const leaf = (await buildManifest(leafApp)).manifest;

    const mid = async (id: string) => {
      const fn = defineFunction({
        id: `${id}.fn`,
        version: '1.0.0',
        input: z.object({}),
        output: z.object({}),
        access: { grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }] },
        requires: [{ id: 'db' }],
        handler: async () => ({}),
      });
      const app = defineApp({
        id,
        name: id,
        version: '1.0.0',
        sdk: '^0.0.0',
        requires: [{ id: 'db' }, { id: 'auth' }],
        functions: [fn],
        grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
        dependencies: { apps: [{ id: 'leaf', range: '^1.0.0' }] },
        entryPoints: { backend: 'src/index.ts' },
      });
      return (await buildManifest(app)).manifest;
    };
    const left = await mid('left');
    const right = await mid('right');
    const rootFn = defineFunction({
      id: 'root.fn',
      version: '1.0.0',
      input: z.object({}),
      output: z.object({}),
      access: { grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }] },
      requires: [{ id: 'db' }],
      handler: async () => ({}),
    });
    const rootApp = defineApp({
      id: 'root',
      name: 'Root',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [{ id: 'db' }, { id: 'auth' }],
      functions: [rootFn],
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
      dependencies: {
        apps: [
          { id: 'left', range: '^1.0.0' },
          { id: 'right', range: '^1.0.0' },
        ],
      },
      entryPoints: { backend: 'src/index.ts' },
    });
    const root = (await buildManifest(rootApp)).manifest;
    const result = resolveInstall({
      candidate: root,
      artifactDigest: DIGEST_A,
      installed: [],
      available: availableFromManifests([
        { manifest: root, digest: DIGEST_A },
        { manifest: left, digest: DIGEST_B },
        { manifest: right, digest: DIGEST_B },
        { manifest: leaf, digest: DIGEST_A },
      ]),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    expect(result.resolved.filter((r) => r.kind === 'app' && r.id === 'leaf')).toHaveLength(1);
  });
});
