/**
 * Interface catalog, slot inspector, extension toggle, alternate implementations (Phase 11).
 * Composition rules live in `@meitheal/registry`; persistence in adapter-sqlite.
 */

import type { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { PlatformError, type Digest, type JsonValue } from '@meitheal/contracts';
import {
  clearImplementationChoice,
  getImplementationChoice,
  listContributionSettings,
  setContributionSetting,
  setImplementationChoice,
  type AppRegistry,
} from '@meitheal/adapter-sqlite';
import { adaptContext, type ManifestInterfaceProvide } from '@meitheal/manifest';
import {
  DEFAULT_UI_PROTOCOL_VERSION,
  listImplementations,
  resolveContributions,
  selectImplementation,
  type CompositionApp,
  type ContributionStatus,
  type InterfaceImplementation,
  type OwnerContributionSetting,
} from '@meitheal/registry';
import { UI_PROTOCOL_VERSION, type UiNode } from '@meitheal/ui-protocol';
import { composeSlots, type SlotContributionInput } from '@meitheal/ui';
import type { ChildSlotKey, ExecSupervisor } from '../exec/exec-supervisor.js';
import type { PolicyService } from '../auth/policy-service.js';
import { assertValidOutgoingTree, treeAsJson } from './ui-validate.js';
import { newId } from '@meitheal/contracts';

export interface InterfaceCatalogItem {
  readonly interfaceId: string;
  readonly version: string;
  readonly kind: string;
  readonly providerAppId: string;
  readonly providerVersion: string;
  readonly route?: string;
  readonly slots: readonly {
    readonly id: string;
    readonly kind?: string;
    readonly multiplicity?: string;
    readonly required?: boolean;
    readonly max?: number;
    readonly accepts?: readonly string[];
    readonly actions?: readonly string[];
  }[];
  readonly surfaceSlots: readonly string[];
  readonly adapters?: readonly string[];
}

export interface SlotInspectorEntry {
  readonly slotId: string;
  readonly kind?: string;
  readonly multiplicity?: string;
  readonly required?: boolean;
  readonly max?: number;
  readonly accepts?: readonly string[];
  readonly actions?: readonly string[];
  readonly contributions: readonly ContributionStatus[];
}

export interface InterfacesService {
  /** Trusted admin (CLI key) — no session policy check. */
  listCatalogTrusted(): readonly InterfaceCatalogItem[];
  inspectTrusted(interfaceId: string): {
    readonly interface: InterfaceCatalogItem;
    readonly slots: readonly SlotInspectorEntry[];
    readonly implementations: readonly InterfaceImplementation[];
    readonly selected?: { readonly appId: string; readonly viewId: string };
  };
  listCatalog(actor: { userId: string; roles: readonly string[] }): readonly InterfaceCatalogItem[];
  inspect(
    actor: { userId: string; roles: readonly string[] },
    interfaceId: string,
  ): {
    readonly interface: InterfaceCatalogItem;
    readonly slots: readonly SlotInspectorEntry[];
    readonly implementations: readonly InterfaceImplementation[];
    readonly selected?: { readonly appId: string; readonly viewId: string };
  };
  setContributionEnabled(
    actor: { userId: string; roles: readonly string[] },
    input: {
      readonly appId: string;
      readonly extensionId: string;
      readonly contributionId: string;
      readonly enabled: boolean;
      readonly order?: number | null;
      readonly roles?: readonly string[] | null;
    },
    opts?: { readonly trustedAdmin?: boolean },
  ): ContributionStatus | undefined;
  selectImplementation(
    actor: { userId: string; roles: readonly string[] },
    input: {
      readonly interfaceId: string;
      readonly appId: string;
      readonly viewId: string;
    },
    opts?: { readonly trustedAdmin?: boolean },
  ): { readonly appId: string; readonly viewId: string };
  clearImplementation(
    actor: { userId: string; roles: readonly string[] },
    interfaceId: string,
    opts?: { readonly trustedAdmin?: boolean },
  ): boolean;
  /**
   * Compose active contributions for an interface.
   * Protocol hosts still mount trees; react-guest hosts return catalog composition (ADR-0012).
   */
  preview(
    actor: { userId: string; roles: readonly string[] },
    input: {
      readonly interfaceId: string;
      readonly context?: { readonly [key: string]: JsonValue };
    },
    opts?: { readonly trustedAdmin?: boolean },
  ): Promise<{
    readonly mode: 'protocol' | 'react-guest';
    readonly tree: JsonValue | null;
    readonly protocolVersion: string;
    readonly implementation: { readonly appId: string; readonly viewId: string };
    readonly isolated: readonly {
      readonly key: string;
      readonly slotId: string;
      readonly reason: string;
    }[];
    readonly contributions: readonly ContributionStatus[];
    readonly slots?: readonly SlotInspectorEntry[];
  }>;
  /** Apps in the active release as composition subjects. */
  compositionApps(): readonly CompositionApp[];
}

export interface InterfacesServiceOptions {
  readonly db: DatabaseSync;
  readonly registry: AppRegistry;
  readonly supervisor: ExecSupervisor;
  readonly policy: PolicyService;
  readonly artifactsRoot: string;
  readonly resolveInstallationId: (appId: string, version: string) => string | undefined;
}

function ownerSettings(db: DatabaseSync): readonly OwnerContributionSetting[] {
  return listContributionSettings(db).map((r) => ({
    appId: r.appId,
    extensionId: r.extensionId,
    contributionId: r.contributionId,
    enabled: r.enabled,
    ...(r.order !== null ? { order: r.order } : {}),
    ...(r.roles !== null ? { roles: r.roles } : {}),
  }));
}

function toCompositionApps(registry: AppRegistry): CompositionApp[] {
  const release = registry.getActiveRelease();
  if (!release) return [];
  const out: CompositionApp[] = [];
  for (const pin of release.apps) {
    const published = registry.getVersion(pin.appId, pin.version);
    if (!published) continue;
    out.push({
      appId: pin.appId,
      version: pin.version,
      manifest: published.manifest,
      status: pin.status === 'active' ? 'active' : 'disabled',
    });
  }
  return out;
}

function catalogItem(
  appId: string,
  version: string,
  contract: ManifestInterfaceProvide,
): InterfaceCatalogItem {
  return {
    interfaceId: contract.id,
    version: contract.version,
    kind: contract.kind,
    providerAppId: appId,
    providerVersion: version,
    ...(contract.route !== undefined ? { route: contract.route } : {}),
    surfaceSlots: contract.surfaceSlots,
    slots: (contract.slots ?? contract.surfaceSlots.map((id) => ({ id }))).map((s) =>
      'kind' in s
        ? {
            id: s.id,
            kind: s.kind,
            multiplicity: s.multiplicity,
            required: s.required,
            max: s.max,
            accepts: s.accepts,
            actions: (s.actions ?? []).map((a: { id: string }) => a.id),
          }
        : { id: (s as { id: string }).id },
    ),
    ...(contract.adapters !== undefined ? { adapters: contract.adapters.map((a) => a.from) } : {}),
  };
}

async function mountOnce(
  supervisor: ExecSupervisor,
  opts: {
    readonly installationId: string;
    readonly appVersion: string;
    readonly artifactDigest: Digest;
    readonly artifactsRoot: string;
    readonly viewId: string;
    readonly releaseId: string;
    readonly auth: { readonly userId: string; readonly roles: readonly string[] };
    readonly context?: { readonly [key: string]: JsonValue };
  },
): Promise<UiNode> {
  const key: ChildSlotKey = {
    installationId: opts.installationId,
    appVersion: opts.appVersion,
    artifactDigest: opts.artifactDigest,
  };
  const sessionId = `uis_${randomBytes(16).toString('hex')}`;
  const correlationId = newId('cor');
  supervisor.retainForUi(key);
  try {
    const raw = await supervisor.uiMount({
      key,
      artifactsRoot: opts.artifactsRoot,
      sessionId,
      viewId: opts.viewId,
      correlationId,
      pin: {
        artifactDigest: opts.artifactDigest,
        releaseId: opts.releaseId,
      },
      auth: opts.auth,
      ...(opts.context !== undefined ? { params: opts.context as JsonValue } : {}),
      ttlMs: 30_000,
      deadlineMs: 30_000,
    });
    const result = raw as {
      type?: string;
      tree?: unknown;
      error?: { message?: string };
    };
    if (result.type === 'error' || !result.tree) {
      throw new PlatformError(
        'INTERNAL',
        result.error?.message ?? 'UI mount for composition failed',
      );
    }
    return assertValidOutgoingTree(result.tree).tree;
  } finally {
    try {
      await supervisor.uiUnmount({
        key,
        artifactsRoot: opts.artifactsRoot,
        sessionId,
        correlationId: newId('cor'),
        deadlineMs: 5_000,
      });
    } catch {
      // best-effort
    }
    supervisor.releaseForUi(key);
  }
}

export function createInterfacesService(options: InterfacesServiceOptions): InterfacesService {
  const { db, registry, supervisor, policy, artifactsRoot, resolveInstallationId } = options;
  const proto = UI_PROTOCOL_VERSION || DEFAULT_UI_PROTOCOL_VERSION;

  function requireOwner(actor: { userId: string; roles: readonly string[] }): void {
    policy.require(actor, 'workspace/interfaces', 'admin');
  }

  function requireRead(actor: { userId: string; roles: readonly string[] }): void {
    policy.require(actor, 'workspace/interfaces', 'read');
  }

  function buildCatalog(): InterfaceCatalogItem[] {
    const apps = toCompositionApps(registry);
    const out: InterfaceCatalogItem[] = [];
    for (const app of apps) {
      if (app.status !== 'active') continue;
      for (const contract of app.manifest.provides.interfaces) {
        out.push(catalogItem(app.appId, app.version, contract));
      }
    }
    return out.sort((a, b) =>
      a.interfaceId < b.interfaceId ? -1 : a.interfaceId > b.interfaceId ? 1 : 0,
    );
  }

  function buildInspect(interfaceId: string) {
    const apps = toCompositionApps(registry);
    const provider = apps.find(
      (a) =>
        a.status === 'active' && a.manifest.provides.interfaces.some((i) => i.id === interfaceId),
    );
    if (!provider) throw new PlatformError('NOT_FOUND', `Unknown interface "${interfaceId}"`);
    const contract = provider.manifest.provides.interfaces.find((i) => i.id === interfaceId)!;
    const item = catalogItem(provider.appId, provider.version, contract);
    const contributions = resolveContributions({
      apps,
      settings: ownerSettings(db),
      uiProtocolVersion: proto,
      interfaceId,
    });
    const slots: SlotInspectorEntry[] = item.slots.map((slot) => ({
      ...slot,
      slotId: slot.id,
      contributions: contributions.filter((c) => c.slot === slot.id),
    }));
    const implementations = listImplementations(apps, interfaceId);
    const choice = getImplementationChoice(db, interfaceId);
    return {
      interface: item,
      slots,
      implementations,
      ...(choice !== undefined ? { selected: { appId: choice.appId, viewId: choice.viewId } } : {}),
    };
  }

  return {
    compositionApps: () => toCompositionApps(registry),

    listCatalogTrusted: () => buildCatalog(),
    inspectTrusted: (interfaceId) => buildInspect(interfaceId),

    listCatalog(actor) {
      requireRead(actor);
      return buildCatalog();
    },

    inspect(actor, interfaceId) {
      requireRead(actor);
      return buildInspect(interfaceId);
    },

    setContributionEnabled(actor, input, opts) {
      if (!opts?.trustedAdmin) requireOwner(actor);
      setContributionSetting(
        db,
        {
          appId: input.appId,
          extensionId: input.extensionId,
          contributionId: input.contributionId,
        },
        {
          enabled: input.enabled,
          ...(input.order !== undefined ? { order: input.order } : {}),
          ...(input.roles !== undefined ? { roles: input.roles } : {}),
        },
        actor.userId,
      );
      const all = resolveContributions({
        apps: toCompositionApps(registry),
        settings: ownerSettings(db),
        uiProtocolVersion: proto,
      });
      return all.find(
        (c) =>
          c.appId === input.appId &&
          c.extensionId === input.extensionId &&
          c.contributionId === input.contributionId,
      );
    },

    selectImplementation(actor, input, opts) {
      if (!opts?.trustedAdmin) requireOwner(actor);
      const apps = toCompositionApps(registry);
      const impls = listImplementations(apps, input.interfaceId);
      const hit = impls.find(
        (i) => i.compatible && i.appId === input.appId && i.viewId === input.viewId,
      );
      if (!hit) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          'Selected implementation is not a compatible page for this interface',
        );
      }
      setImplementationChoice(
        db,
        { interfaceId: input.interfaceId, appId: input.appId, viewId: input.viewId },
        actor.userId,
      );
      return { appId: input.appId, viewId: input.viewId };
    },

    clearImplementation(actor, interfaceId, opts) {
      if (!opts?.trustedAdmin) requireOwner(actor);
      return clearImplementationChoice(db, interfaceId);
    },

    async preview(actor, input, opts) {
      if (!opts?.trustedAdmin) requireRead(actor);
      const apps = toCompositionApps(registry);
      const release = registry.getActiveRelease();
      if (!release) throw new PlatformError('NOT_FOUND', 'No active release');

      const detail = buildInspect(input.interfaceId);
      const providerAppId = detail.interface.providerAppId;
      const selected = selectImplementation(detail.implementations, detail.selected, providerAppId);
      if (!selected) {
        throw new PlatformError('NOT_FOUND', 'No compatible page implementation');
      }
      if (!opts?.trustedAdmin) {
        policy.require(actor, `interface/${selected.viewId}`, 'read');
      }

      const hostPin = release.apps.find((a) => a.appId === selected.appId && a.status === 'active');
      if (!hostPin) throw new PlatformError('NOT_FOUND', 'Implementation app is not active');
      const hostInstall = resolveInstallationId(selected.appId, hostPin.version);
      if (!hostInstall) throw new PlatformError('NOT_FOUND', 'Missing installation');

      const activeContribs = detail.slots
        .flatMap((s) => s.contributions)
        .filter((c) => {
          if (c.state !== 'active') return false;
          if (c.roles !== undefined && c.roles.length > 0) {
            return c.roles.some((r) => actor.roles.includes(r));
          }
          return true;
        });

      const hostPublished = registry.getVersion(selected.appId, hostPin.version);
      const hostDeclare = hostPublished?.manifest.views?.find((v) => v.id === selected.viewId);
      const hostMode = hostDeclare?.uiMode === 'react-guest' ? 'react-guest' : 'protocol';

      // React-guest hosts compose in the shell via iframes — return catalog composition only.
      if (hostMode === 'react-guest') {
        return {
          mode: 'react-guest',
          tree: null,
          protocolVersion: proto,
          implementation: { appId: selected.appId, viewId: selected.viewId },
          isolated: [],
          contributions: activeContribs,
          slots: detail.slots,
        };
      }

      const hostContext = input.context ?? {};
      const hostTree = await mountOnce(supervisor, {
        installationId: hostInstall,
        appVersion: hostPin.version,
        artifactDigest: hostPin.artifactDigest as Digest,
        artifactsRoot,
        viewId: selected.viewId,
        releaseId: release.releaseId,
        auth: { userId: actor.userId, roles: actor.roles },
        context: hostContext,
      });

      const slotAccepts = new Map(detail.slots.map((s) => [s.slotId, s.accepts] as const));
      const slotInputs: SlotContributionInput[] = [];
      for (const c of activeContribs) {
        const key = `${c.appId}.${c.extensionId}.${c.contributionId}`;
        const accepts = slotAccepts.get(c.slot);
        try {
          if (!opts?.trustedAdmin) {
            policy.require(actor, `interface/${c.viewId}`, 'read');
          }
          const pin = release.apps.find((a) => a.appId === c.appId && a.status === 'active');
          if (!pin) throw new Error('app not active');
          const installId = resolveInstallationId(c.appId, pin.version);
          if (!installId) throw new Error('missing installation');
          const provider = apps.find((a) => a.appId === detail.interface.providerAppId);
          const contract = provider?.manifest.provides.interfaces.find(
            (i) => i.id === input.interfaceId,
          );
          const adapter =
            c.adaptedFrom !== undefined
              ? contract?.adapters?.find((a) => a.from === c.adaptedFrom)
              : undefined;
          const contribContext = adapter ? adaptContext(adapter, hostContext) : { ...hostContext };
          const tree = await mountOnce(supervisor, {
            installationId: installId,
            appVersion: pin.version,
            artifactDigest: pin.artifactDigest as Digest,
            artifactsRoot,
            viewId: c.viewId,
            releaseId: release.releaseId,
            auth: { userId: actor.userId, roles: actor.roles },
            context: contribContext,
          });
          slotInputs.push({
            key,
            slotId: c.slot,
            title: c.title,
            tree,
            ...(accepts !== undefined ? { accepts } : {}),
          });
        } catch (err) {
          slotInputs.push({
            key,
            slotId: c.slot,
            title: c.title,
            tree: null,
            error: err instanceof Error ? err.message : 'contribution failed',
            ...(accepts !== undefined ? { accepts } : {}),
          });
        }
      }

      const composed = composeSlots(hostTree, slotInputs);
      const validated = assertValidOutgoingTree(composed.tree);
      return {
        mode: 'protocol',
        tree: treeAsJson(validated.tree),
        protocolVersion: proto,
        implementation: { appId: selected.appId, viewId: selected.viewId },
        isolated: composed.isolated,
        contributions: activeContribs,
      };
    },
  };
}
