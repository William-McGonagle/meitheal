import { compareVersions, isValidVersion } from '@meitheal/contracts';
import {
  adaptActionId,
  adaptSlotId,
  findInterfaceAdapter,
  satisfies,
  type AppManifest,
  type ManifestContribution,
  type ManifestExtension,
  type ManifestInterfaceAdapter,
  type ManifestInterfaceProvide,
  type ManifestSlot,
} from '@meitheal/manifest';
import { diagnostic, pushDiagnostic } from './diagnostics.js';
import type { RegistryDiagnostic } from './types.js';

/**
 * Interface / extension composition rules (Phase 11). Pure and deterministic.
 *
 * Three independent versions are in play and never conflated:
 *  - the **interface contract version** (`provides.interfaces[].version`, SemVer),
 *  - the **implementation artifact version** (the app version that ships the page / contribution),
 *  - the **UI protocol version** (`@meitheal/ui-protocol`, checked against `contribution.uiProtocol`).
 */

/** Used when the workspace does not state which UI protocol it serves. */
export const DEFAULT_UI_PROTOCOL_VERSION = '1.0.0';

/** An app as seen by composition: manifest + whether the active release has it enabled. */
export interface CompositionApp {
  readonly appId: string;
  readonly version: string;
  readonly manifest: AppManifest;
  readonly status: 'active' | 'disabled';
}

export interface OwnerContributionSetting {
  readonly appId: string;
  readonly extensionId: string;
  readonly contributionId: string;
  readonly enabled: boolean;
  /** Overrides the manifest order when set. */
  readonly order?: number | null;
  /** Overrides the manifest role allow-list when set (empty array = nobody). */
  readonly roles?: readonly string[] | null;
}

export type ContributionState =
  'active' | 'disabled-by-owner' | 'app-disabled' | 'target-missing' | 'incompatible';

export interface ContributionStatus {
  readonly appId: string;
  readonly appVersion: string;
  readonly extensionId: string;
  readonly contributionId: string;
  readonly interfaceId: string;
  /** Slot as declared by the extension (its own vocabulary). */
  readonly declaredSlot: string;
  /** Slot on the provider's current contract; equal to `declaredSlot` unless adapted. */
  readonly slot: string;
  readonly viewId: string;
  readonly title: string;
  readonly order: number;
  readonly roles?: readonly string[];
  readonly actions: readonly string[];
  readonly state: ContributionState;
  readonly reason?: string;
  readonly providerAppId?: string;
  readonly providerVersion?: string;
  readonly extensionRange: string;
  /** Present when the extension was written for an older contract and an adapter bridges it. */
  readonly adaptedFrom?: string;
}

export interface InterfaceProviderRef {
  readonly appId: string;
  readonly version: string;
  readonly contract: ManifestInterfaceProvide;
}

/** Active (not disabled) providers by interface id. At most one provider per id (route conflict rule). */
export function indexInterfaceProviders(
  apps: readonly CompositionApp[],
): ReadonlyMap<string, InterfaceProviderRef> {
  const out = new Map<string, InterfaceProviderRef>();
  for (const app of apps) {
    if (app.status !== 'active') continue;
    for (const contract of app.manifest.provides.interfaces) {
      if (!out.has(contract.id)) {
        out.set(contract.id, { appId: app.appId, version: app.version, contract });
      }
    }
  }
  return out;
}

export interface ContributionEvaluation {
  readonly ok: boolean;
  readonly code?: 'target-missing' | 'incompatible';
  readonly reason?: string;
  readonly slot?: string;
  readonly adapter?: ManifestInterfaceAdapter;
}

function slotsOf(contract: ManifestInterfaceProvide): readonly ManifestSlot[] | undefined {
  return contract.slots;
}

function safeSatisfies(version: string, range: string): boolean {
  try {
    return isValidVersion(version) && satisfies(version, range);
  } catch {
    return false;
  }
}

/**
 * Can this contribution be composed into the provider's CURRENT contract?
 * Direct when the contract version satisfies the extension range, otherwise only through a declared
 * adapter that covers the lowest version the extension accepts.
 */
export function evaluateContribution(
  extension: ManifestExtension,
  contribution: ManifestContribution,
  provider: InterfaceProviderRef | undefined,
  options: { readonly uiProtocolVersion: string },
): ContributionEvaluation {
  if (provider === undefined) {
    return {
      ok: false,
      code: 'target-missing',
      reason: `interface "${extension.interface.id}" has no active provider`,
    };
  }
  const contract = provider.contract;
  let adapter: ManifestInterfaceAdapter | undefined;
  if (!safeSatisfies(contract.version, extension.interface.range)) {
    adapter = findInterfaceAdapter(contract.adapters ?? [], extension.interface.range);
    if (adapter === undefined) {
      return {
        ok: false,
        code: 'incompatible',
        reason: `interface ${contract.id}@${contract.version} does not satisfy "${extension.interface.range}" and declares no adapter for it`,
      };
    }
  }
  if (!safeSatisfies(options.uiProtocolVersion, contribution.uiProtocol)) {
    return {
      ok: false,
      code: 'incompatible',
      reason: `UI protocol ${options.uiProtocolVersion} does not satisfy "${contribution.uiProtocol}"`,
    };
  }
  const slot = adaptSlotId(adapter, contribution.slot);
  const typed = slotsOf(contract);
  const declared = typed?.find((s) => s.id === slot);
  if (typed !== undefined ? declared === undefined : !contract.surfaceSlots.includes(slot)) {
    return {
      ok: false,
      code: 'incompatible',
      reason: `slot "${contribution.slot}"${slot === contribution.slot ? '' : ` (adapted to "${slot}")`} does not exist on ${contract.id}@${contract.version}`,
    };
  }
  if (declared !== undefined) {
    const offered = new Set(declared.actions.map((a) => a.id));
    for (const action of contribution.actions ?? []) {
      const mapped = adaptActionId(adapter, action);
      if (!offered.has(mapped)) {
        return {
          ok: false,
          code: 'incompatible',
          reason: `slot "${slot}" does not offer action "${action}"`,
        };
      }
    }
  } else if ((contribution.actions ?? []).length > 0) {
    return {
      ok: false,
      code: 'incompatible',
      reason: `slot "${slot}" declares no action contracts`,
    };
  }
  return { ok: true, slot, ...(adapter !== undefined ? { adapter } : {}) };
}

function settingKey(appId: string, extensionId: string, contributionId: string): string {
  return `${appId}\u0000${extensionId}\u0000${contributionId}`;
}

export interface ResolveContributionsInput {
  readonly apps: readonly CompositionApp[];
  readonly settings?: readonly OwnerContributionSetting[];
  readonly uiProtocolVersion: string;
  /** Restrict to a single interface (host page mount). */
  readonly interfaceId?: string;
}

/**
 * All contributions declared by apps in the release, evaluated against active providers and owner
 * settings, in render order (order asc, then app id, extension id, contribution id).
 */
export function resolveContributions(
  input: ResolveContributionsInput,
): readonly ContributionStatus[] {
  const providers = indexInterfaceProviders(input.apps);
  const settings = new Map<string, OwnerContributionSetting>();
  for (const s of input.settings ?? []) {
    settings.set(settingKey(s.appId, s.extensionId, s.contributionId), s);
  }
  const out: ContributionStatus[] = [];
  for (const app of input.apps) {
    for (const ext of app.manifest.provides.extensions ?? []) {
      if (input.interfaceId !== undefined && ext.interface.id !== input.interfaceId) continue;
      const provider = providers.get(ext.interface.id);
      for (const c of ext.contributions) {
        const setting = settings.get(settingKey(app.appId, ext.id, c.id));
        const evaluation = evaluateContribution(ext, c, provider, {
          uiProtocolVersion: input.uiProtocolVersion,
        });
        let state: ContributionState;
        let reason = evaluation.reason;
        if (app.status !== 'active') {
          state = 'app-disabled';
          reason = 'app is disabled';
        } else if (!evaluation.ok) {
          state = evaluation.code === 'target-missing' ? 'target-missing' : 'incompatible';
        } else if (setting !== undefined && !setting.enabled) {
          state = 'disabled-by-owner';
          reason = 'disabled by the workspace owner';
        } else {
          state = 'active';
          reason = undefined;
        }
        const roles =
          setting?.roles !== undefined && setting.roles !== null ? setting.roles : c.roles;
        const order =
          setting?.order !== undefined && setting.order !== null ? setting.order : c.order;
        out.push({
          appId: app.appId,
          appVersion: app.version,
          extensionId: ext.id,
          contributionId: c.id,
          interfaceId: ext.interface.id,
          declaredSlot: c.slot,
          slot: evaluation.slot ?? c.slot,
          viewId: c.view,
          title: c.title,
          order,
          ...(roles !== undefined ? { roles } : {}),
          actions: c.actions ?? [],
          state,
          ...(reason !== undefined ? { reason } : {}),
          ...(provider !== undefined
            ? { providerAppId: provider.appId, providerVersion: provider.version }
            : {}),
          extensionRange: ext.interface.range,
          ...(evaluation.adapter !== undefined ? { adaptedFrom: evaluation.adapter.from } : {}),
        });
      }
    }
  }
  return out.sort(
    (a, b) =>
      a.order - b.order ||
      cmp(a.appId, b.appId) ||
      cmp(a.extensionId, b.extensionId) ||
      cmp(a.contributionId, b.contributionId),
  );
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Page implementations: views declaring `implements` an interface the provider currently offers. */
export interface InterfaceImplementation {
  readonly appId: string;
  readonly appVersion: string;
  readonly viewId: string;
  readonly title: string;
  readonly interfaceId: string;
  readonly range: string;
  /** Adapter bridging an older implementation onto the provider's newer contract. */
  readonly adapter?: ManifestInterfaceAdapter;
  readonly compatible: boolean;
  readonly reason?: string;
}

export function listImplementations(
  apps: readonly CompositionApp[],
  interfaceId: string,
): readonly InterfaceImplementation[] {
  const provider = indexInterfaceProviders(apps).get(interfaceId);
  const out: InterfaceImplementation[] = [];
  for (const app of apps) {
    if (app.status !== 'active') continue;
    for (const view of app.manifest.views ?? []) {
      if (view.implements?.interface !== interfaceId) continue;
      const base = {
        appId: app.appId,
        appVersion: app.version,
        viewId: view.id,
        title: view.title,
        interfaceId,
        range: view.implements.range,
      };
      if (provider === undefined) {
        out.push({
          ...base,
          compatible: false,
          reason: `interface "${interfaceId}" has no active provider`,
        });
        continue;
      }
      if (safeSatisfies(provider.contract.version, view.implements.range)) {
        out.push({ ...base, compatible: true });
        continue;
      }
      const adapter = findInterfaceAdapter(provider.contract.adapters ?? [], view.implements.range);
      out.push(
        adapter === undefined
          ? {
              ...base,
              compatible: false,
              reason: `interface ${interfaceId}@${provider.contract.version} does not satisfy "${view.implements.range}" and declares no adapter`,
            }
          : { ...base, compatible: true, adapter },
      );
    }
  }
  return out.sort((a, b) => cmp(a.appId, b.appId) || cmp(a.viewId, b.viewId));
}

/**
 * Which implementation renders the interface page: the owner's selection when it is still compatible,
 * otherwise the provider app's own implementation, otherwise the first compatible one.
 */
export function selectImplementation(
  implementations: readonly InterfaceImplementation[],
  selected: { readonly appId: string; readonly viewId: string } | undefined,
  providerAppId: string | undefined,
): InterfaceImplementation | undefined {
  const usable = implementations.filter((i) => i.compatible);
  if (selected !== undefined) {
    const hit = usable.find((i) => i.appId === selected.appId && i.viewId === selected.viewId);
    if (hit !== undefined) return hit;
  }
  return usable.find((i) => i.appId === providerAppId) ?? usable[0];
}

/* ------------------------------------------------------------------ upgrade rules */

function propsOf(schema: unknown): { props: Set<string>; required: Set<string> } {
  const rec = (schema ?? {}) as { properties?: Record<string, unknown>; required?: unknown };
  return {
    props: new Set(Object.keys(rec.properties ?? {})),
    required: new Set(Array.isArray(rec.required) ? (rec.required as string[]) : []),
  };
}

function majorOf(version: string): number {
  return Number(version.split('.')[0]);
}

/**
 * Compare two versions of the same interface contract.
 *  - A required slot can never be removed (any version bump).
 *  - Within a major line the contract may only grow: slots, actions, accepted components, bounds and
 *    context fields cannot be removed or narrowed, and new context fields must be optional.
 *  - A new major may break; installed extensions then need an adapter (see {@link checkComposition}).
 */
export function checkInterfaceUpgrade(
  prev: ManifestInterfaceProvide,
  next: ManifestInterfaceProvide,
  pathPrefix = `provides.interfaces.${next.id}`,
): readonly RegistryDiagnostic[] {
  const out: RegistryDiagnostic[] = [];
  const prevTyped = new Map((prev.slots ?? []).map((s) => [s.id, s]));
  const nextTyped = new Map((next.slots ?? []).map((s) => [s.id, s]));
  const nextIds = new Set(next.surfaceSlots);

  for (const id of prev.surfaceSlots) {
    if (nextIds.has(id)) continue;
    const required = prevTyped.get(id)?.required === true;
    if (required) {
      pushDiagnostic(
        out,
        diagnostic(
          'REQUIRED_SLOT_REMOVED',
          `${pathPrefix}.slots.${id}`,
          `required slot "${id}" of ${prev.id}@${prev.version} is removed by ${next.version}`,
          'error',
          { interfaceId: prev.id, slot: id, from: prev.version, to: next.version },
        ),
      );
    } else if (majorOf(prev.version) === majorOf(next.version)) {
      pushDiagnostic(
        out,
        diagnostic(
          'INTERFACE_INCOMPATIBLE',
          `${pathPrefix}.slots.${id}`,
          `slot "${id}" removed within major ${majorOf(prev.version)} (${prev.version} → ${next.version}); removal needs a new major version`,
          'error',
          { interfaceId: prev.id, slot: id, from: prev.version, to: next.version },
        ),
      );
    }
  }

  if (majorOf(prev.version) === majorOf(next.version)) {
    const bad = (path: string, message: string): void =>
      pushDiagnostic(
        out,
        diagnostic('INTERFACE_INCOMPATIBLE', path, message, 'error', {
          interfaceId: prev.id,
          from: prev.version,
          to: next.version,
        }),
      );
    for (const [id, was] of prevTyped) {
      const now = nextTyped.get(id);
      if (now === undefined) continue;
      const p = `${pathPrefix}.slots.${id}`;
      if (now.kind !== was.kind) bad(p, `slot "${id}" changed kind ${was.kind} → ${now.kind}`);
      for (const type of was.accepts) {
        if (!now.accepts.includes(type)) bad(p, `slot "${id}" no longer accepts ${type}`);
      }
      if (was.multiplicity === 'many' && now.multiplicity === 'one') {
        bad(p, `slot "${id}" multiplicity narrowed many → one`);
      }
      if (now.max < was.max) bad(p, `slot "${id}" max reduced ${was.max} → ${now.max}`);
      if (was.required && !now.required) {
        // Relaxing `required` would let a later version remove the slot silently.
        bad(
          p,
          `slot "${id}" is required in ${prev.version} and cannot be relaxed within the major`,
        );
      }
      const nowActions = new Set(now.actions.map((a) => a.id));
      for (const a of was.actions) {
        if (!nowActions.has(a.id)) bad(p, `slot "${id}" no longer offers action "${a.id}"`);
      }
    }
    if (prev.route !== undefined && next.route !== prev.route) {
      bad(`${pathPrefix}.route`, `route changed ${prev.route} → ${next.route ?? '(none)'}`);
    }
    const before = propsOf(prev.contextSchema);
    const after = propsOf(next.contextSchema);
    for (const name of before.props) {
      if (!after.props.has(name)) bad(`${pathPrefix}.context`, `context field "${name}" removed`);
    }
    for (const name of after.required) {
      if (!before.required.has(name)) {
        bad(`${pathPrefix}.context`, `context field "${name}" became required`);
      }
    }
  }

  if (compareVersions(next.version, prev.version) < 0) {
    pushDiagnostic(
      out,
      diagnostic(
        'INTERFACE_INCOMPATIBLE',
        pathPrefix,
        `interface version must not decrease (${prev.version} → ${next.version})`,
        'error',
      ),
    );
  }
  return out;
}

export interface CheckCompositionInput {
  /** Post-change world: every app that will be live (candidate included, replaced app excluded). */
  readonly apps: readonly CompositionApp[];
  /** Previous version of the candidate (upgrade); used for contract evolution rules. */
  readonly previous?: AppManifest;
  readonly candidate: AppManifest;
  readonly uiProtocolVersion: string;
}

/**
 * Validate composition before activation: the candidate's own extensions against active providers,
 * and every installed extension against interface contracts the candidate provides or upgrades.
 */
export function checkComposition(input: CheckCompositionInput): readonly RegistryDiagnostic[] {
  const out: RegistryDiagnostic[] = [];
  const providers = indexInterfaceProviders(input.apps);

  // 1. Candidate-provided contracts: evolution rules vs the previous version.
  if (input.previous !== undefined) {
    for (const next of input.candidate.provides.interfaces) {
      const prev = input.previous.provides.interfaces.find((i) => i.id === next.id);
      if (prev !== undefined) {
        for (const d of checkInterfaceUpgrade(prev, next)) pushDiagnostic(out, d);
      }
    }
    for (const prev of input.previous.provides.interfaces) {
      if (input.candidate.provides.interfaces.some((i) => i.id === prev.id)) continue;
      const requiredSlots = (prev.slots ?? []).filter((s) => s.required);
      const dependents = input.apps.filter(
        (a) =>
          a.appId !== input.candidate.id &&
          a.status === 'active' &&
          (a.manifest.provides.extensions ?? []).some((e) => e.interface.id === prev.id),
      );
      if (requiredSlots.length > 0 || dependents.length > 0) {
        pushDiagnostic(
          out,
          diagnostic(
            'REQUIRED_SLOT_REMOVED',
            `provides.interfaces.${prev.id}`,
            `interface "${prev.id}" is dropped by ${input.candidate.version} but ${
              requiredSlots.length > 0
                ? `has required slots (${requiredSlots.map((s) => s.id).join(', ')})`
                : `is extended by ${dependents.map((a) => a.appId).join(', ')}`
            }`,
            'error',
            { interfaceId: prev.id },
          ),
        );
      }
    }
  }

  // 2. Candidate's own extensions against active providers.
  for (const ext of input.candidate.provides.extensions ?? []) {
    const provider = providers.get(ext.interface.id);
    for (const c of ext.contributions) {
      const result = evaluateContribution(ext, c, provider, {
        uiProtocolVersion: input.uiProtocolVersion,
      });
      if (result.ok) continue;
      pushDiagnostic(
        out,
        diagnostic(
          result.code === 'target-missing' ? 'EXTENSION_TARGET_MISSING' : 'INTERFACE_INCOMPATIBLE',
          `provides.extensions.${ext.id}.contributions.${c.id}`,
          result.reason ?? 'contribution cannot be composed',
          'error',
          { extensionId: ext.id, contributionId: c.id, interfaceId: ext.interface.id },
        ),
      );
    }
  }

  // 3. Installed extensions / page implementations against contracts the candidate provides.
  for (const next of input.candidate.provides.interfaces) {
    const provider = providers.get(next.id);
    if (provider === undefined || provider.appId !== input.candidate.id) continue;
    for (const app of input.apps) {
      if (app.appId === input.candidate.id || app.status !== 'active') continue;
      for (const ext of app.manifest.provides.extensions ?? []) {
        if (ext.interface.id !== next.id) continue;
        for (const c of ext.contributions) {
          const result = evaluateContribution(ext, c, provider, {
            uiProtocolVersion: input.uiProtocolVersion,
          });
          if (result.ok) continue;
          pushDiagnostic(
            out,
            diagnostic(
              'INTERFACE_INCOMPATIBLE',
              `provides.interfaces.${next.id}`,
              `installed extension ${app.appId}/${ext.id} (contribution "${c.id}") would break: ${result.reason ?? 'incompatible'}`,
              'error',
              {
                interfaceId: next.id,
                appId: app.appId,
                extensionId: ext.id,
                contributionId: c.id,
              },
            ),
          );
        }
      }
    }
  }
  return out;
}

/** Uninstalling a provider leaves installed extensions dormant, never broken: report, don't block. */
export function checkUninstallComposition(
  apps: readonly CompositionApp[],
  appId: string,
): readonly RegistryDiagnostic[] {
  const target = apps.find((a) => a.appId === appId);
  if (target === undefined) return [];
  const out: RegistryDiagnostic[] = [];
  for (const iface of target.manifest.provides.interfaces) {
    const dependents = apps.filter(
      (a) =>
        a.appId !== appId &&
        a.status === 'active' &&
        (a.manifest.provides.extensions ?? []).some((e) => e.interface.id === iface.id),
    );
    if (dependents.length === 0) continue;
    pushDiagnostic(
      out,
      diagnostic(
        'EXTENSION_TARGET_MISSING',
        `provides.interfaces.${iface.id}`,
        `uninstalling "${appId}" leaves extensions from ${dependents
          .map((a) => a.appId)
          .join(', ')} dormant (interface "${iface.id}" has no provider)`,
        'warning',
        { interfaceId: iface.id, dependents: dependents.map((a) => a.appId) },
      ),
    );
  }
  return out;
}
