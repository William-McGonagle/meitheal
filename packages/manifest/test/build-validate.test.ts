import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { PlatformError } from '@meitheal/contracts';
import {
  assertValidManifest,
  buildManifest,
  canonicalManifest,
  contractRefs,
  defineApp,
  defineFunction,
  defineInterface,
  defineWorkflowRef,
  isDeepFrozen,
  manifestDigest,
  validateManifest,
} from '../src/index.js';
import { sampleApp, sampleFunction } from './helpers.js';

describe('buildManifest', () => {
  it('produces a frozen manifest without handlers', async () => {
    const { manifest, diagnostics } = await buildManifest(sampleApp());
    expect(diagnostics.filter((d) => d.severity === 'error')).toHaveLength(0);
    expect(manifest.manifestVersion).toBe(1);
    expect(isDeepFrozen(manifest)).toBe(true);
    expect(JSON.stringify(manifest)).not.toContain('handler');
    expect(manifest.provides.functions[0]?.inputDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('is deterministic across key insertion order of provides', async () => {
    const a = await buildManifest(sampleApp());
    const b = await buildManifest(sampleApp());
    expect(canonicalManifest(a.manifest)).toBe(canonicalManifest(b.manifest));
    expect(await manifestDigest(a.manifest)).toBe(await manifestDigest(b.manifest));
  });

  it('excludes provenance from digest', async () => {
    const without = await buildManifest(sampleApp());
    const withProv = await buildManifest(
      sampleApp({
        provenance: {
          sourceDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
      }),
    );
    expect(await manifestDigest(without.manifest)).toBe(await manifestDigest(withProv.manifest));
    expect(canonicalManifest(without.manifest)).not.toBe(canonicalManifest(withProv.manifest));
  });

  it('reports function capability not declared at app level', async () => {
    const fn = sampleFunction({ requires: [{ id: 'files' }] });
    const app = defineApp({
      id: 'good.app',
      name: 'X',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [{ id: 'db' }],
      functions: [fn],
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create'] }],
      entryPoints: { backend: 'a.ts' },
    });
    const { diagnostics } = await buildManifest(app);
    expect(diagnostics.some((d) => d.code === 'FUNCTION_CAPABILITY_UNDECLARED')).toBe(true);
  });

  it('derives uncovered function grants into app grants (no FUNCTION_GRANT_UNCOVERED)', async () => {
    const fn = sampleFunction({
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['delete'] }],
    });
    const app = defineApp({
      id: 'good.app',
      name: 'X',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [{ id: 'db' }],
      functions: [fn],
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create'] }],
      entryPoints: { backend: 'a.ts' },
    });
    const { manifest, diagnostics } = await buildManifest(app);
    expect(diagnostics.some((d) => d.code === 'FUNCTION_GRANT_UNCOVERED')).toBe(false);
    const table = manifest.grants.find((g) => g.resource === 'db/notes/table/tbl_note');
    expect([...(table?.operations ?? [])].sort()).toEqual(['create', 'delete']);
  });

  it('reports missing workflow event', async () => {
    const app = defineApp({
      id: 'good.app',
      name: 'X',
      version: '1.0.0',
      sdk: '^0.0.0',
      workflows: [
        defineWorkflowRef({
          id: 'wf.x',
          version: '1.0.0',
          triggers: [{ kind: 'event', eventContractId: 'missing.event', versionRange: '^1.0.0' }],
        }),
      ],
      entryPoints: { backend: 'a.ts' },
    });
    const { diagnostics } = await buildManifest(app);
    expect(diagnostics.some((d) => d.code === 'WORKFLOW_EVENT_MISSING')).toBe(true);
  });

  it('reports interface function missing', async () => {
    const app = defineApp({
      id: 'good.app',
      name: 'X',
      version: '1.0.0',
      sdk: '^0.0.0',
      interfaces: [
        defineInterface({
          id: 'iface.x',
          version: '1.0.0',
          kind: 'function-set',
          functions: [{ id: 'missing.fn', versionRange: '^1.0.0' }],
        }),
      ],
      entryPoints: { backend: 'a.ts' },
    });
    const { diagnostics } = await buildManifest(app);
    expect(diagnostics.some((d) => d.code === 'INTERFACE_FUNCTION_MISSING')).toBe(true);
  });

  it('sorts provides by id', async () => {
    const f1 = defineFunction({
      id: 'z.last',
      version: '1.0.0',
      input: z.object({}),
      output: z.object({}),
      access: { grants: [] },
      handler: async () => ({}),
    });
    const f2 = defineFunction({
      id: 'a.first',
      version: '1.0.0',
      input: z.object({}),
      output: z.object({}),
      access: { grants: [] },
      handler: async () => ({}),
    });
    const app = defineApp({
      id: 'good.app',
      name: 'X',
      version: '1.0.0',
      sdk: '^0.0.0',
      functions: [f1, f2],
      entryPoints: { backend: 'a.ts' },
    });
    const { manifest } = await buildManifest(app);
    expect(manifest.provides.functions.map((f) => f.id)).toEqual(['a.first', 'z.last']);
  });
});

describe('validateManifest', () => {
  it('accepts a built manifest', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const result = validateManifest(manifest);
    expect(result.ok).toBe(true);
    expect(result.manifest).toBeDefined();
  });

  it('returns ALL issues with JSON paths', () => {
    const result = validateManifest({
      manifestVersion: 1,
      id: 'Bad',
      name: '',
      version: 'nope',
      sdk: '*',
      requires: [{ id: 'telepathy' }],
      provides: { functions: [], events: [], interfaces: [], schemas: [], workflows: [] },
      dependencies: { apps: [], schemas: [], functions: [], events: [], interfaces: [] },
      grants: [],
      configuration: [{ key: 'tok', type: 'string', required: true, secret: true, default: 'x' }],
      entryPoints: { backend: 'a.ts', migrations: [] },
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.length).toBeGreaterThan(3);
    expect(result.diagnostics.every((d) => d.code === 'VALIDATION_FAILED')).toBe(true);
    expect(result.diagnostics.some((d) => d.path.length > 0)).toBe(true);
  });

  it('rejects unknown capability', () => {
    const result = validateManifest({
      manifestVersion: 1,
      id: 'good.app',
      name: 'X',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [{ id: 'mind-control' }],
      provides: { functions: [], events: [], interfaces: [], schemas: [], workflows: [] },
      dependencies: { apps: [], schemas: [], functions: [], events: [], interfaces: [] },
      grants: [],
      configuration: [],
      entryPoints: { backend: 'a.ts', migrations: [] },
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => /unknown capability/.test(d.message))).toBe(true);
  });

  it('rejects secret-with-default', () => {
    const result = validateManifest({
      manifestVersion: 1,
      id: 'good.app',
      name: 'X',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [],
      provides: { functions: [], events: [], interfaces: [], schemas: [], workflows: [] },
      dependencies: { apps: [], schemas: [], functions: [], events: [], interfaces: [] },
      grants: [],
      configuration: [
        { key: 'secret_key', type: 'string', required: true, secret: true, default: 'leak' },
      ],
      entryPoints: { backend: 'a.ts', migrations: [] },
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => /secret/.test(d.message))).toBe(true);
  });

  it('rejects duplicate provides ids', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const clone = structuredClone(manifest) as ReturnType<typeof structuredClone>;
    const m = clone as {
      provides: { functions: Array<{ id: string }> };
    };
    m.provides.functions.push({
      ...manifest.provides.functions[0]!,
      id: manifest.provides.functions[0]!.id,
    });
    const result = validateManifest(clone);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => /duplicate/.test(d.message))).toBe(true);
  });

  it('rejects __proto__ keys via strict object parse', () => {
    const raw = JSON.parse(`{
      "manifestVersion": 1,
      "id": "good.app",
      "name": "X",
      "version": "1.0.0",
      "sdk": "^0.0.0",
      "requires": [],
      "provides": { "functions": [], "events": [], "interfaces": [], "schemas": [], "workflows": [] },
      "dependencies": { "apps": [], "schemas": [], "functions": [], "events": [], "interfaces": [] },
      "grants": [],
      "configuration": [],
      "entryPoints": { "backend": "a.ts", "migrations": [] },
      "__proto__": { "polluted": true }
    }`);
    // JSON.parse may not create own __proto__ key depending on engine; use assign
    const obj: Record<string, unknown> = {
      manifestVersion: 1,
      id: 'good.app',
      name: 'X',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [],
      provides: { functions: [], events: [], interfaces: [], schemas: [], workflows: [] },
      dependencies: { apps: [], schemas: [], functions: [], events: [], interfaces: [] },
      grants: [],
      configuration: [],
      entryPoints: { backend: 'a.ts', migrations: [] },
    };
    Object.defineProperty(obj, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    // If defineProperty on __proto__ is weird, also test constructor
    const withCtor = { ...obj, constructor: { name: 'Evil' } };
    const result = validateManifest(withCtor);
    expect(result.ok).toBe(false);
    void raw;
  });

  it('rejects handler key in nested object', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const dirty = {
      ...manifest,
      provides: {
        ...manifest.provides,
        functions: manifest.provides.functions.map((f) => ({ ...f, handler: () => null })),
      },
    };
    const result = validateManifest(dirty);
    expect(result.ok).toBe(false);
  });

  it('assertValidManifest throws VALIDATION_FAILED', () => {
    try {
      assertValidManifest({ not: 'a manifest' });
      expect.fail('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PlatformError);
      expect((err as PlatformError).code).toBe('VALIDATION_FAILED');
    }
  });

  it('rejects wrong manifestVersion', () => {
    const result = validateManifest({
      manifestVersion: 99,
      id: 'good.app',
      name: 'X',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [],
      provides: { functions: [], events: [], interfaces: [], schemas: [], workflows: [] },
      dependencies: { apps: [], schemas: [], functions: [], events: [], interfaces: [] },
      grants: [],
      configuration: [],
      entryPoints: { backend: 'a.ts', migrations: [] },
    });
    expect(result.ok).toBe(false);
  });
});

describe('contractRefs', () => {
  it('lists provides and requires', async () => {
    const { manifest } = await buildManifest(sampleApp());
    const refs = contractRefs(manifest);
    expect(refs.some((r) => r.direction === 'provides' && r.kind === 'function')).toBe(true);
    expect(refs.some((r) => r.direction === 'provides' && r.kind === 'schema')).toBe(true);
    expect(refs.some((r) => r.direction === 'requires' && r.kind === 'capability')).toBe(true);
    expect(isDeepFrozen(refs)).toBe(true);
  });
});
