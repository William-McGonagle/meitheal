import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildManifest,
  defineApp,
  defineExtension,
  defineInterface,
  SLOT_ACCEPTS,
  type AppManifest,
} from '@meitheal/manifest';
import {
  checkComposition,
  checkInterfaceUpgrade,
  listImplementations,
  planInstall,
  planUninstall,
  planUpgrade,
  resolveContributions,
  resolveInstall,
  selectImplementation,
  type CompositionApp,
  type InstalledApp,
} from '../src/index.js';
import { DIGEST_A, DIGEST_B, baseWorkspace, emptyAvailable } from './helpers.js';

const PROTO = '1.1.0';

function surface(version: string, over: Partial<Parameters<typeof defineInterface>[0]> = {}) {
  return defineInterface({
    id: 'crm.account-page',
    version,
    kind: 'surface-slot',
    route: '/accounts/:accountId',
    context: z.object({ accountId: z.string() }),
    slots: [
      {
        id: 'toolbar',
        kind: 'toolbar',
        accepts: SLOT_ACCEPTS.actions,
        multiplicity: 'many',
        required: true,
      },
      {
        id: 'sidebar',
        kind: 'sidebar-panel',
        accepts: SLOT_ACCEPTS.panel,
        multiplicity: 'many',
        actions: [{ id: 'refresh' }],
      },
    ],
    ...over,
  });
}

async function host(version: string, over: Partial<Parameters<typeof defineInterface>[0]> = {}) {
  const { manifest } = await buildManifest(
    defineApp({
      id: 'crm',
      name: 'CRM',
      version: version === '1.0.0' ? '1.0.0' : version,
      sdk: '^0.0.0',
      requires: [],
      interfaces: [surface(version, over)],
      views: [
        {
          id: 'crm.account',
          title: 'Account',
          implements: { interface: 'crm.account-page', range: `^${version.split('.')[0]}.0.0` },
        },
      ],
      entryPoints: { backend: 'a.ts' },
    }),
  );
  return manifest;
}

async function notes(range = '^1.0.0', slot = 'sidebar', actions: string[] = []) {
  const { manifest } = await buildManifest(
    defineApp({
      id: 'notes',
      name: 'Notes',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [],
      views: [{ id: 'notes.panel', title: 'Notes' }],
      dependencies: { interfaces: [{ id: 'crm.account-page', range }] },
      extensions: [
        defineExtension({
          id: 'notes.ext',
          interface: { id: 'crm.account-page', range },
          contributions: [{ id: 'panel', slot, view: 'notes.panel', title: 'Notes', actions }],
        }),
      ],
      entryPoints: { backend: 'a.ts' },
    }),
  );
  return manifest;
}

const app = (manifest: AppManifest, status: 'active' | 'disabled' = 'active'): CompositionApp => ({
  appId: manifest.id,
  version: manifest.version,
  manifest,
  status,
});

const installed = (manifest: AppManifest): InstalledApp => ({
  appId: manifest.id,
  version: manifest.version,
  artifactDigest: DIGEST_A,
  manifest,
  grants: [],
  installationId: `inst_${manifest.id}`,
  status: 'active',
});

describe('resolveContributions', () => {
  it('composes a v1 extension on a minor-compatible v2 surface', async () => {
    const v2 = await host('1.1.0');
    const result = resolveContributions({
      apps: [app(v2), app(await notes())],
      uiProtocolVersion: PROTO,
    });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ state: 'active', slot: 'sidebar', providerVersion: '1.1.0' });
    expect(result[0]?.adaptedFrom).toBeUndefined();
  });

  it('is incompatible on a new major without an adapter, composes with one', async () => {
    const plain = await host('2.0.0');
    const bad = resolveContributions({
      apps: [app(plain), app(await notes())],
      uiProtocolVersion: PROTO,
    });
    expect(bad[0]?.state).toBe('incompatible');

    const adapted = await host('2.0.0', {
      adapters: [{ from: '^1.0.0', slots: { side: 'sidebar' } }],
    });
    const ok = resolveContributions({
      apps: [app(adapted), app(await notes('^1.0.0', 'side'))],
      uiProtocolVersion: PROTO,
    });
    expect(ok[0]).toMatchObject({ state: 'active', slot: 'sidebar', adaptedFrom: '^1.0.0' });
  });

  it('reports owner-disabled, app-disabled, target-missing; applies owner order/roles', async () => {
    const h = await host('1.0.0');
    const n = await notes();
    const settings = (over: object) => [
      { appId: 'notes', extensionId: 'notes.ext', contributionId: 'panel', enabled: true, ...over },
    ];
    expect(
      resolveContributions({
        apps: [app(h), app(n)],
        settings: settings({ enabled: false }),
        uiProtocolVersion: PROTO,
      })[0]?.state,
    ).toBe('disabled-by-owner');
    expect(
      resolveContributions({ apps: [app(h), app(n, 'disabled')], uiProtocolVersion: PROTO })[0]
        ?.state,
    ).toBe('app-disabled');
    expect(resolveContributions({ apps: [app(n)], uiProtocolVersion: PROTO })[0]?.state).toBe(
      'target-missing',
    );
    const tuned = resolveContributions({
      apps: [app(h), app(n)],
      settings: settings({ order: -5, roles: ['owner'] }),
      uiProtocolVersion: PROTO,
    })[0];
    expect(tuned).toMatchObject({ order: -5, roles: ['owner'] });
  });

  it('rejects slots / actions the contract does not offer', async () => {
    const h = await host('1.0.0');
    const missing = resolveContributions({
      apps: [app(h), app(await notes('^1.0.0', 'nope'))],
      uiProtocolVersion: PROTO,
    });
    expect(missing[0]?.state).toBe('incompatible');
    const noAction = resolveContributions({
      apps: [app(h), app(await notes('^1.0.0', 'toolbar', ['refresh']))],
      uiProtocolVersion: PROTO,
    });
    expect(noAction[0]?.reason).toMatch(/does not offer action/);
    const ok = resolveContributions({
      apps: [app(h), app(await notes('^1.0.0', 'sidebar', ['refresh']))],
      uiProtocolVersion: PROTO,
    });
    expect(ok[0]?.state).toBe('active');
  });
});

describe('implementations', () => {
  it('lists compatible implementations and honours owner selection', async () => {
    const h = await host('1.1.0');
    const impls = listImplementations([app(h)], 'crm.account-page');
    expect(impls).toHaveLength(1);
    expect(selectImplementation(impls, undefined, 'crm')?.viewId).toBe('crm.account');
    expect(selectImplementation(impls, { appId: 'x', viewId: 'y' }, 'crm')?.viewId).toBe(
      'crm.account',
    );
  });
});

describe('checkInterfaceUpgrade', () => {
  it('rejects removal of a required slot even on a new major', async () => {
    const prev = (await host('1.0.0')).provides.interfaces[0]!;
    const next = (
      await host('2.0.0', {
        slots: [{ id: 'sidebar', kind: 'sidebar-panel', accepts: SLOT_ACCEPTS.panel }],
      })
    ).provides.interfaces[0]!;
    const codes = checkInterfaceUpgrade(prev, next).map((d) => d.code);
    expect(codes).toContain('REQUIRED_SLOT_REMOVED');
  });

  it('rejects breaking changes within a major but allows growth', async () => {
    const prev = (await host('1.0.0')).provides.interfaces[0]!;
    const grown = (
      await host('1.1.0', {
        slots: [
          {
            id: 'toolbar',
            kind: 'toolbar',
            accepts: SLOT_ACCEPTS.actions,
            multiplicity: 'many',
            required: true,
          },
          {
            id: 'sidebar',
            kind: 'sidebar-panel',
            accepts: SLOT_ACCEPTS.panel,
            multiplicity: 'many',
            actions: [{ id: 'refresh' }],
          },
          { id: 'footer', kind: 'content', accepts: SLOT_ACCEPTS.text },
        ],
      })
    ).provides.interfaces[0]!;
    expect(checkInterfaceUpgrade(prev, grown)).toEqual([]);

    const narrowed = (
      await host('1.2.0', {
        slots: [
          {
            id: 'toolbar',
            kind: 'toolbar',
            accepts: SLOT_ACCEPTS.actions,
            multiplicity: 'many',
            required: true,
          },
          { id: 'sidebar', kind: 'sidebar-panel', accepts: ['Text'], multiplicity: 'many' },
        ],
      })
    ).provides.interfaces[0]!;
    expect(checkInterfaceUpgrade(prev, narrowed).map((d) => d.code)).toContain(
      'INTERFACE_INCOMPATIBLE',
    );
  });
});

describe('planning with composition', () => {
  const ws = () => baseWorkspace({ uiProtocolVersion: PROTO });

  it('installs an extender when the host is live; rejects when there is no provider', async () => {
    const h = await host('1.0.0');
    const n = await notes();
    const okPlan = await planInstall({
      candidate: n,
      artifactDigest: DIGEST_B,
      installed: [installed(h)],
      available: {
        ...emptyAvailable(),
        interfaces: [
          {
            id: 'crm.account-page',
            version: '1.0.0',
            providerAppId: 'crm',
            providerVersion: '1.0.0',
          },
        ],
      },
      workspace: ws(),
    });
    expect(okPlan.ok).toBe(true);

    const noHost = await planInstall({
      candidate: n,
      artifactDigest: DIGEST_B,
      installed: [],
      available: {
        ...emptyAvailable(),
        interfaces: [
          {
            id: 'crm.account-page',
            version: '1.0.0',
            providerAppId: 'crm',
            providerVersion: '1.0.0',
          },
        ],
      },
      workspace: ws(),
    });
    expect(noHost.ok).toBe(false);
    expect(noHost.diagnostics.map((d) => d.code)).toContain('EXTENSION_TARGET_MISSING');
  });

  it('blocks a host upgrade that would break an installed extension, allows it with an adapter', async () => {
    const h1 = await host('1.0.0');
    const n = await notes();
    const available = {
      ...emptyAvailable(),
      interfaces: [
        { id: 'crm.account-page', version: '1.0.0' },
        { id: 'crm.account-page', version: '2.0.0' },
      ],
    };
    const blocked = await planUpgrade({
      candidate: await host('2.0.0'),
      artifactDigest: DIGEST_B,
      installed: [installed(h1), installed(n)],
      available,
      workspace: ws(),
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.diagnostics.map((d) => d.code)).toContain('INTERFACE_INCOMPATIBLE');

    const adapted = await planUpgrade({
      candidate: await host('2.0.0', { adapters: [{ from: '^1.0.0' }] }),
      artifactDigest: DIGEST_B,
      installed: [installed(h1), installed(n)],
      available,
      workspace: ws(),
    });
    expect(adapted.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(adapted.ok).toBe(true);
  });

  it('uninstalling the provider only warns; uninstalling the extender is silent', async () => {
    const h = await host('1.0.0');
    const n = await notes();
    const host_ = await planUninstall({
      appId: 'crm',
      installed: [installed(h), installed(n)],
      workspace: ws(),
    });
    expect(host_.ok).toBe(true);
    expect(host_.diagnostics.map((d) => d.severity)).toEqual(['warning']);
    const ext = await planUninstall({
      appId: 'notes',
      installed: [installed(h), installed(n)],
      workspace: ws(),
    });
    expect(ext.diagnostics).toEqual([]);
  });
});

describe('resolver adapter coverage', () => {
  it('resolves an interface dependency through adapterFrom', async () => {
    const n = await notes('^1.0.0');
    const unadapted = resolveInstall({
      candidate: n,
      artifactDigest: DIGEST_B,
      installed: [],
      available: {
        ...emptyAvailable(),
        interfaces: [{ id: 'crm.account-page', version: '2.0.0' }],
      },
      workspace: baseWorkspace(),
    });
    expect(unadapted.ok).toBe(false);
    const adapted = resolveInstall({
      candidate: n,
      artifactDigest: DIGEST_B,
      installed: [],
      available: {
        ...emptyAvailable(),
        interfaces: [{ id: 'crm.account-page', version: '2.0.0', adapterFrom: ['^1.0.0'] }],
      },
      workspace: baseWorkspace(),
    });
    expect(adapted.ok).toBe(true);
    expect(adapted.resolved.find((r) => r.kind === 'interface')?.version).toBe('2.0.0');
  });
});

describe('checkComposition', () => {
  it('flags dropping an extended interface', async () => {
    const h = await host('1.0.0');
    const { manifest: other } = await buildManifest(
      defineApp({
        id: 'crm',
        name: 'CRM',
        version: '1.1.0',
        sdk: '^0.0.0',
        requires: [],
        entryPoints: { backend: 'a.ts' },
      }),
    );
    const diags = checkComposition({
      apps: [app(other), app(await notes())],
      previous: h,
      candidate: other,
      uiProtocolVersion: PROTO,
    });
    expect(diags.map((d) => d.code)).toContain('REQUIRED_SLOT_REMOVED');
  });
});
