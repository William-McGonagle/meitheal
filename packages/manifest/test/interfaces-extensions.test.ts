import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  adaptContext,
  adaptSlotId,
  buildManifest,
  defineApp,
  defineExtension,
  defineInterface,
  findInterfaceAdapter,
  manifestDigest,
  minVersionOfRange,
  SLOT_ACCEPTS,
  validateManifest,
  generateTypes,
  ManifestAuthoringError,
} from '../src/index.js';
import { sampleApp } from './helpers.js';

const hostInterface = () =>
  defineInterface({
    id: 'crm.account-page',
    version: '2.1.0',
    kind: 'surface-slot',
    route: '/accounts/:accountId',
    context: z.object({ accountId: z.string(), tier: z.string().optional() }),
    slots: [
      { id: 'toolbar', kind: 'toolbar', accepts: ['Button'], multiplicity: 'many', max: 4 },
      {
        id: 'sidebar',
        kind: 'sidebar-panel',
        accepts: SLOT_ACCEPTS.panel,
        multiplicity: 'many',
        required: false,
        actions: [{ id: 'refresh', input: z.object({ force: z.boolean().optional() }) }],
      },
    ],
    adapters: [
      {
        from: '^1.0.0',
        context: { rename: { accountId: 'id' }, defaults: { tier: 'standard' } },
        slots: { side: 'sidebar' },
      },
    ],
  });

describe('defineInterface slots', () => {
  it('derives surfaceSlots from typed slots and freezes the contract', () => {
    const iface = hostInterface();
    expect(iface.surfaceSlots).toEqual(['toolbar', 'sidebar']);
    expect(iface.slots?.find((s) => s.id === 'toolbar')?.accepts).toEqual(['Button']);
    expect(iface.contextSchema).toBeDefined();
    expect(iface.route).toBe('/accounts/:accountId');
  });

  it('rejects route params that are not context properties', () => {
    expect(() =>
      defineInterface({
        id: 'crm.bad',
        version: '1.0.0',
        kind: 'surface-slot',
        route: '/accounts/:missing',
        context: z.object({ accountId: z.string() }),
        slots: [{ id: 'main', kind: 'content', accepts: SLOT_ACCEPTS.text }],
      }),
    ).toThrow(ManifestAuthoringError);
  });

  it('rejects unknown component types and duplicate slots', () => {
    expect(() =>
      defineInterface({
        id: 'crm.bad',
        version: '1.0.0',
        kind: 'surface-slot',
        slots: [{ id: 'main', kind: 'content', accepts: ['Script' as never] }],
      }),
    ).toThrow(ManifestAuthoringError);
    expect(() =>
      defineInterface({
        id: 'crm.bad',
        version: '1.0.0',
        kind: 'surface-slot',
        slots: [
          { id: 'main', kind: 'content', accepts: SLOT_ACCEPTS.text },
          { id: 'main', kind: 'content', accepts: SLOT_ACCEPTS.text },
        ],
      }),
    ).toThrow(ManifestAuthoringError);
  });
});

describe('defineExtension', () => {
  it('validates contributions', () => {
    const ext = defineExtension({
      id: 'notes.account-ext',
      interface: { id: 'crm.account-page', range: '^1.0.0' },
      contributions: [{ id: 'notes-panel', slot: 'sidebar', view: 'notes.panel', title: 'Notes' }],
    });
    expect(ext.contributions[0]?.order).toBe(100);
    expect(ext.contributions[0]?.uiProtocol).toBe('^1.0.0');
  });

  it('rejects duplicate contribution ids and bad orders', () => {
    expect(() =>
      defineExtension({
        id: 'notes.ext',
        interface: { id: 'crm.account-page', range: '^1.0.0' },
        contributions: [
          { id: 'a', slot: 'sidebar', view: 'v', title: 'A' },
          { id: 'a', slot: 'sidebar', view: 'v', title: 'B' },
        ],
      }),
    ).toThrow(ManifestAuthoringError);
    expect(() =>
      defineExtension({
        id: 'notes.ext',
        interface: { id: 'crm.account-page', range: '^1.0.0' },
        contributions: [{ id: 'a', slot: 'sidebar', view: 'v', title: 'A', order: 5000 }],
      }),
    ).toThrow(ManifestAuthoringError);
  });
});

describe('manifest with interfaces + extensions', () => {
  it('builds, validates and keeps legacy manifests unchanged', async () => {
    const legacy = await buildManifest(sampleApp());
    expect(legacy.manifest.provides.extensions).toBeUndefined();

    const host = await buildManifest(
      sampleApp({
        id: 'crm',
        interfaces: [hostInterface()],
        views: [
          {
            id: 'crm.account',
            title: 'Account',
            implements: { interface: 'crm.account-page', range: '^2.0.0' },
          },
        ],
      }),
    );
    expect(host.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const iface = host.manifest.provides.interfaces.find((i) => i.id === 'crm.account-page');
    expect(iface?.contextDigest).toMatch(/^sha256:/);
    expect(() => validateManifest(host.manifest)).not.toThrow();

    const ext = await buildManifest(
      sampleApp({
        id: 'notes',
        interfaces: [],
        views: [{ id: 'notes.panel', title: 'Notes panel' }],
        dependencies: { interfaces: [{ id: 'crm.account-page', range: '^1.0.0' }] },
        extensions: [
          defineExtension({
            id: 'notes.account-ext',
            interface: { id: 'crm.account-page', range: '^1.0.0' },
            contributions: [
              { id: 'notes-panel', slot: 'sidebar', view: 'notes.panel', title: 'Notes' },
            ],
          }),
        ],
      }),
    );
    expect(ext.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(ext.manifest.provides.extensions).toHaveLength(1);
    expect(await manifestDigest(ext.manifest)).toMatch(/^sha256:/);
  });

  it('flags undeclared interface / missing view', async () => {
    const { diagnostics } = await buildManifest(
      sampleApp({
        id: 'notes',
        interfaces: [],
        views: [],
        extensions: [
          defineExtension({
            id: 'notes.account-ext',
            interface: { id: 'crm.account-page', range: '^1.0.0' },
            contributions: [{ id: 'p', slot: 'sidebar', view: 'notes.panel', title: 'Notes' }],
          }),
        ],
      }),
    );
    const codes = diagnostics.map((d) => d.code);
    expect(codes).toContain('EXTENSION_INTERFACE_UNDECLARED');
    expect(codes).toContain('EXTENSION_VIEW_MISSING');
  });

  it('emits typed context + slot action unions', async () => {
    const { manifest } = await buildManifest(
      sampleApp({ id: 'crm', interfaces: [hostInterface()] }),
    );
    const result = await generateTypes({ manifest, schemas: [], capabilities: manifest.requires });
    const out = result.files.find((f) => f.path === 'interfaces.ts')?.content ?? '';
    expect(out).toContain('Context =');
    expect(out).toContain('SlotActions = "refresh"');
  });
});

describe('interface adapters', () => {
  it('finds adapter by the minimum version the extension accepts', () => {
    const adapters = hostInterface().adapters ?? [];
    expect(findInterfaceAdapter(adapters, '^1.0.0')?.from).toBe('^1.0.0');
    expect(findInterfaceAdapter(adapters, '^1.4.0')?.from).toBe('^1.0.0');
    expect(findInterfaceAdapter(adapters, '^0.5.0')).toBeUndefined();
    expect(minVersionOfRange('^1.2.3')).toBe('1.2.3');
  });

  it('maps old-shape context, slot ids', () => {
    const adapter = hostInterface().adapters?.[0];
    if (adapter === undefined) throw new Error('adapter');
    expect(adaptContext(adapter, { accountId: 'a1' })).toEqual({ id: 'a1', tier: 'standard' });
    expect(adaptSlotId(adapter, 'side')).toBe('sidebar');
  });
});

describe('defineApp extensions', () => {
  it('rejects non-extension values', () => {
    expect(() => defineApp({ ...baseApp(), extensions: [{} as never] })).toThrow();
  });
});

function baseApp() {
  return {
    id: 'x.app',
    name: 'X',
    version: '1.0.0',
    sdk: '^0.0.0',
    requires: [],
    entryPoints: { backend: 'a.ts' },
  };
}
