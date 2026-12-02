import { PlatformError, compareVersions, isValidVersion, type Digest } from '@meitheal/contracts';
import {
  minVersionOfRange,
  satisfies,
  type AppManifest,
  type VersionedDependency,
} from '@meitheal/manifest';
import { diagnostic, hasErrors, pushDiagnostic } from './diagnostics.js';
import { MAX_CYCLE_PATH, MAX_RESOLVED_DEPS } from './limits.js';
import type {
  AvailableContractVersion,
  AvailableContracts,
  InstalledApp,
  RegistryDiagnostic,
  ResolveInstallInput,
  ResolveInstallResult,
  ResolvedDependency,
  WorkspaceContext,
} from './types.js';

function maxSatisfyingBounded(versions: readonly string[], range: string): string | undefined {
  let best: string | undefined;
  for (const v of versions) {
    if (!isValidVersion(v)) continue;
    try {
      if (!satisfies(v, range)) continue;
    } catch {
      continue;
    }
    if (best === undefined || compareVersions(v, best) > 0) best = v;
  }
  return best;
}

function versionsOf(list: readonly AvailableContractVersion[], id: string): string[] {
  return list.filter((c) => c.id === id).map((c) => c.version);
}

function findContract(
  list: readonly AvailableContractVersion[],
  id: string,
  version: string,
): AvailableContractVersion | undefined {
  return list.find((c) => c.id === id && c.version === version);
}

function maxAdapterCovered(
  available: readonly AvailableContractVersion[],
  dep: VersionedDependency,
): string | undefined {
  let min: string;
  try {
    min = minVersionOfRange(dep.range);
  } catch {
    return undefined;
  }
  let best: string | undefined;
  for (const c of available) {
    if (c.id !== dep.id || !isValidVersion(c.version)) continue;
    const covered = (c.adapterFrom ?? []).some((from) => {
      try {
        return satisfies(min, from);
      } catch {
        return false;
      }
    });
    if (covered && (best === undefined || compareVersions(c.version, best) > 0)) best = c.version;
  }
  return best;
}

function resolveContractDeps(
  kind: 'schema' | 'function' | 'event' | 'interface',
  deps: readonly VersionedDependency[],
  available: readonly AvailableContractVersion[],
  resolved: ResolvedDependency[],
  diagnostics: RegistryDiagnostic[],
  pathPrefix: string,
): void {
  for (const dep of deps) {
    const path = `${pathPrefix}.${kind}s.${dep.id}`;
    const candidates = versionsOf(available, dep.id);
    if (candidates.length === 0) {
      if (dep.optional) {
        pushDiagnostic(
          diagnostics,
          diagnostic(
            'MISSING_DEPENDENCY',
            path,
            `optional ${kind} "${dep.id}" not available`,
            'warning',
            { id: dep.id, kind, optional: true },
          ),
        );
        continue;
      }
      pushDiagnostic(
        diagnostics,
        diagnostic(
          'MISSING_DEPENDENCY',
          path,
          `missing ${kind} dependency "${dep.id}" (range ${dep.range})`,
          'error',
          { id: dep.id, kind, range: dep.range },
        ),
      );
      continue;
    }
    let version = maxSatisfyingBounded(candidates, dep.range);
    if (version === undefined && kind === 'interface') {
      // An interface version may still serve an older range through a declared adapter.
      version = maxAdapterCovered(available, dep);
    }
    if (version === undefined) {
      pushDiagnostic(
        diagnostics,
        diagnostic(
          'INCOMPATIBLE_RANGE',
          path,
          `no available version of ${kind} "${dep.id}" satisfies range "${dep.range}" (have: ${candidates.join(', ')})`,
          'error',
          {
            id: dep.id,
            kind,
            range: dep.range,
            available: candidates.slice(0, 32),
          },
        ),
      );
      continue;
    }
    const hit = findContract(available, dep.id, version);
    const entry: ResolvedDependency = {
      kind,
      id: dep.id,
      range: dep.range,
      version,
      optional: dep.optional,
    };
    if (hit?.digest !== undefined) {
      (entry as { digest?: string }).digest = hit.digest;
    }
    if (hit?.providerAppId !== undefined) {
      (entry as { providerAppId?: string }).providerAppId = hit.providerAppId;
    }
    if (resolved.length < MAX_RESOLVED_DEPS) resolved.push(entry);
  }
}

/**
 * Intersect ranges for the same contract id: if two required ranges cannot
 * share a single exact version from available, emit INCOMPATIBLE_RANGE.
 * Schemas may still resolve to different exact versions when requested as
 * distinct dependencies — here we only fail when the same id appears twice
 * with ranges that share no common candidate.
 */
function detectDiamondConflicts(
  deps: readonly VersionedDependency[],
  available: readonly AvailableContractVersion[],
  kind: string,
  diagnostics: RegistryDiagnostic[],
): void {
  const byId = new Map<string, VersionedDependency[]>();
  for (const d of deps) {
    const list = byId.get(d.id) ?? [];
    list.push(d);
    byId.set(d.id, list);
  }
  for (const [id, list] of byId) {
    if (list.length < 2) continue;
    const versions = versionsOf(available, id);
    const common = versions.filter((v) =>
      list.every((d) => {
        try {
          return satisfies(v, d.range);
        } catch {
          return false;
        }
      }),
    );
    if (common.length === 0 && list.some((d) => !d.optional)) {
      pushDiagnostic(
        diagnostics,
        diagnostic(
          'INCOMPATIBLE_RANGE',
          `dependencies.${kind}s.${id}`,
          `diamond conflict: ranges for ${kind} "${id}" have no common version (${list.map((d) => d.range).join(' ∩ ')})`,
          'error',
          {
            id,
            kind,
            ranges: list.map((d) => d.range),
          },
        ),
      );
    }
  }
}

function checkSdk(
  manifest: AppManifest,
  workspace: WorkspaceContext,
  resolved: ResolvedDependency[],
  diagnostics: RegistryDiagnostic[],
): void {
  const range = manifest.sdk;
  let satisfied: boolean;
  try {
    satisfied = satisfies(workspace.sdkVersion, range);
  } catch {
    satisfied = false;
  }
  if (!satisfied) {
    pushDiagnostic(
      diagnostics,
      diagnostic(
        'SDK_RANGE_UNSATISFIED',
        'sdk',
        `workspace SDK ${workspace.sdkVersion} does not satisfy app range "${range}"`,
        'error',
        { sdkVersion: workspace.sdkVersion, range },
      ),
    );
    return;
  }
  if (resolved.length < MAX_RESOLVED_DEPS) {
    resolved.push({
      kind: 'sdk',
      id: 'sdk',
      range,
      version: workspace.sdkVersion,
      optional: false,
    });
  }
}

function checkCapabilities(
  manifest: AppManifest,
  workspace: WorkspaceContext,
  resolved: ResolvedDependency[],
  diagnostics: RegistryDiagnostic[],
): void {
  const byId = new Map(workspace.runtimeCapabilities.map((c) => [c.id, c]));
  for (const req of manifest.requires) {
    const path = `requires.${req.id}`;
    const optional = req.optional === true;
    const cap = byId.get(req.id);
    if (cap === undefined || cap.status === 'unavailable') {
      pushDiagnostic(
        diagnostics,
        diagnostic(
          'CAPABILITY_UNAVAILABLE',
          path,
          `runtime capability "${req.id}" is unavailable`,
          optional ? 'warning' : 'error',
          { capability: req.id, status: cap?.status ?? 'missing', optional },
        ),
      );
      if (optional && resolved.length < MAX_RESOLVED_DEPS) {
        resolved.push({
          kind: 'capability',
          id: req.id,
          range: req.minProtocol ?? '*',
          version: '0.0.0',
          optional: true,
        });
      }
      continue;
    }
    if (req.minProtocol !== undefined) {
      const proto = cap.protocolVersion;
      if (proto === undefined || !isValidVersion(proto)) {
        pushDiagnostic(
          diagnostics,
          diagnostic(
            'CAPABILITY_UNAVAILABLE',
            path,
            `capability "${req.id}" does not advertise a protocol version (need >= ${req.minProtocol})`,
            optional ? 'warning' : 'error',
            { capability: req.id, minProtocol: req.minProtocol, optional },
          ),
        );
        continue;
      }
      if (compareVersions(proto, req.minProtocol) < 0) {
        pushDiagnostic(
          diagnostics,
          diagnostic(
            'CAPABILITY_UNAVAILABLE',
            path,
            `capability "${req.id}" protocol ${proto} is below required ${req.minProtocol}`,
            optional ? 'warning' : 'error',
            {
              capability: req.id,
              protocolVersion: proto,
              minProtocol: req.minProtocol,
              optional,
            },
          ),
        );
        continue;
      }
    }
    const entry: ResolvedDependency = {
      kind: 'capability',
      id: req.id,
      range: req.minProtocol ?? '*',
      version: cap.protocolVersion ?? '0.0.0',
      optional,
    };
    if (resolved.length < MAX_RESOLVED_DEPS) resolved.push(entry);
  }
}

function checkOneVersionPerApp(
  candidate: AppManifest,
  installed: readonly InstalledApp[],
  diagnostics: RegistryDiagnostic[],
): void {
  const live = installed.filter((a) => a.appId === candidate.id && a.status !== 'disabled');
  // Install of a new version of an already-installed app is an upgrade path;
  // resolve still allows it (planUpgrade handles grant diffs). Multiple distinct
  // live versions of the same id are rejected.
  const otherVersions = live.filter((a) => a.version !== candidate.version);
  if (otherVersions.length > 1) {
    pushDiagnostic(
      diagnostics,
      diagnostic(
        'MULTIPLE_APP_VERSIONS',
        `apps.${candidate.id}`,
        `more than one live version of app "${candidate.id}" is installed`,
        'error',
        {
          versions: otherVersions.map((a) => a.version),
        },
      ),
    );
  }
}

function providerKey(kind: string, id: string): string {
  return `${kind}:${id}`;
}

function checkRouteConflicts(
  candidate: AppManifest,
  installed: readonly InstalledApp[],
  diagnostics: RegistryDiagnostic[],
): void {
  const claimed = new Map<string, string>();
  for (const app of installed) {
    if (app.appId === candidate.id) continue;
    if (app.status === 'disabled') continue;
    for (const f of app.manifest.provides.functions) {
      claimed.set(providerKey('function', f.id), `${app.appId}@${app.version}`);
    }
    for (const e of app.manifest.provides.events) {
      claimed.set(providerKey('event', e.id), `${app.appId}@${app.version}`);
    }
    for (const i of app.manifest.provides.interfaces) {
      claimed.set(providerKey('interface', i.id), `${app.appId}@${app.version}`);
    }
  }

  const check = (kind: 'function' | 'event' | 'interface', id: string): void => {
    const key = providerKey(kind, id);
    const other = claimed.get(key);
    if (other !== undefined) {
      pushDiagnostic(
        diagnostics,
        diagnostic(
          'ROUTE_CONFLICT',
          `provides.${kind}s.${id}`,
          `${kind} id "${id}" is already provided by ${other}`,
          'error',
          { kind, id, existing: other, candidate: `${candidate.id}@${candidate.version}` },
        ),
      );
    }
  };

  for (const f of candidate.provides.functions) check('function', f.id);
  for (const e of candidate.provides.events) check('event', e.id);
  for (const i of candidate.provides.interfaces) check('interface', i.id);
}

interface AppNode {
  readonly appId: string;
  readonly version: string;
  readonly manifest: AppManifest;
  readonly artifactDigest: Digest;
}

function buildAppIndex(
  candidate: AppManifest,
  artifactDigest: Digest,
  installed: readonly InstalledApp[],
  available: AvailableContracts,
): Map<string, AppNode[]> {
  const map = new Map<string, AppNode[]>();
  const push = (node: AppNode): void => {
    const list = map.get(node.appId) ?? [];
    if (!list.some((n) => n.version === node.version)) list.push(node);
    map.set(node.appId, list);
  };
  push({
    appId: candidate.id,
    version: candidate.version,
    manifest: candidate,
    artifactDigest,
  });
  for (const a of installed) {
    push({
      appId: a.appId,
      version: a.version,
      manifest: a.manifest,
      artifactDigest: a.artifactDigest,
    });
  }
  for (const a of available.apps) {
    push({
      appId: a.appId,
      version: a.version,
      manifest: a.manifest,
      artifactDigest: a.artifactDigest,
    });
  }
  return map;
}

function resolveAppDeps(
  candidate: AppManifest,
  artifactDigest: Digest,
  installed: readonly InstalledApp[],
  available: AvailableContracts,
  resolved: ResolvedDependency[],
  diagnostics: RegistryDiagnostic[],
): void {
  const index = buildAppIndex(candidate, artifactDigest, installed, available);
  const visiting = new Set<string>();
  const visitStack: string[] = [];
  const done = new Set<string>();

  const visit = (appId: string, version: string, range: string | null): void => {
    const key = `${appId}@${version}`;
    if (done.has(key)) return;
    if (visiting.has(key)) {
      const idx = visitStack.indexOf(key);
      const cycle =
        idx >= 0
          ? [...visitStack.slice(idx), key].slice(0, MAX_CYCLE_PATH)
          : [...visitStack, key].slice(0, MAX_CYCLE_PATH);
      pushDiagnostic(
        diagnostics,
        diagnostic(
          'DEPENDENCY_CYCLE',
          `dependencies.apps.${appId}`,
          `app dependency cycle: ${cycle.join(' → ')}`,
          'error',
          { cycle },
        ),
      );
      return;
    }
    const versions = index.get(appId) ?? [];
    const node =
      range === null
        ? versions.find((v) => v.version === version)
        : (() => {
            const match = maxSatisfyingBounded(
              versions.map((v) => v.version),
              range,
            );
            return match === undefined ? undefined : versions.find((v) => v.version === match);
          })();
    if (node === undefined) {
      // Missing handled by caller for direct deps; transitive gaps reported here.
      if (range !== null) {
        pushDiagnostic(
          diagnostics,
          diagnostic(
            'MISSING_DEPENDENCY',
            `dependencies.apps.${appId}`,
            `missing app dependency "${appId}" (range ${range})`,
            'error',
            { id: appId, kind: 'app', range },
          ),
        );
      }
      return;
    }
    visiting.add(key);
    visitStack.push(key);
    for (const dep of node.manifest.dependencies.apps) {
      const candidates = index.get(dep.id) ?? [];
      const ver = maxSatisfyingBounded(
        candidates.map((c) => c.version),
        dep.range,
      );
      if (ver === undefined) {
        if (!dep.optional) {
          pushDiagnostic(
            diagnostics,
            diagnostic(
              candidates.length === 0 ? 'MISSING_DEPENDENCY' : 'INCOMPATIBLE_RANGE',
              `dependencies.apps.${dep.id}`,
              candidates.length === 0
                ? `missing app dependency "${dep.id}" (range ${dep.range})`
                : `no available version of app "${dep.id}" satisfies "${dep.range}"`,
              'error',
              {
                id: dep.id,
                kind: 'app',
                range: dep.range,
                available: candidates.map((c) => c.version).slice(0, 32),
              },
            ),
          );
        }
        continue;
      }
      visit(dep.id, ver, null);
      if (resolved.length < MAX_RESOLVED_DEPS) {
        const already = resolved.some(
          (r) => r.kind === 'app' && r.id === dep.id && r.version === ver,
        );
        if (!already) {
          resolved.push({
            kind: 'app',
            id: dep.id,
            range: dep.range,
            version: ver,
            optional: dep.optional,
          });
        }
      }
    }
    visitStack.pop();
    visiting.delete(key);
    done.add(key);
  };

  // Seed with the candidate itself so its app deps are walked.
  visit(candidate.id, candidate.version, null);

  // Also resolve direct app deps onto the resolved list (visit may have already).
  for (const dep of candidate.dependencies.apps) {
    const candidates = index.get(dep.id) ?? [];
    const ver = maxSatisfyingBounded(
      candidates.map((c) => c.version),
      dep.range,
    );
    if (ver === undefined) continue;
    if (
      !resolved.some((r) => r.kind === 'app' && r.id === dep.id && r.version === ver) &&
      resolved.length < MAX_RESOLVED_DEPS
    ) {
      resolved.push({
        kind: 'app',
        id: dep.id,
        range: dep.range,
        version: ver,
        optional: dep.optional,
      });
    }
  }
}

/**
 * Resolve SemVer ranges on a candidate app to exact versions.
 * Pure and deterministic: equal inputs → equal resolved lists + diagnostics.
 */
export function resolveInstall(input: ResolveInstallInput): ResolveInstallResult {
  if (input === null || typeof input !== 'object') {
    throw new PlatformError('VALIDATION_FAILED', 'resolveInstall input must be an object');
  }
  const { candidate, artifactDigest, installed, available, workspace } = input;
  if (candidate === null || typeof candidate !== 'object') {
    throw new PlatformError('VALIDATION_FAILED', 'candidate manifest is required');
  }
  if (typeof artifactDigest !== 'string' || !artifactDigest.startsWith('sha256:')) {
    throw new PlatformError('VALIDATION_FAILED', 'artifactDigest must be a sha256 digest');
  }
  if (!Array.isArray(installed)) {
    throw new PlatformError('VALIDATION_FAILED', 'installed must be an array');
  }

  const resolved: ResolvedDependency[] = [];
  const diagnostics: RegistryDiagnostic[] = [];

  checkSdk(candidate, workspace, resolved, diagnostics);
  checkCapabilities(candidate, workspace, resolved, diagnostics);
  checkOneVersionPerApp(candidate, installed, diagnostics);
  checkRouteConflicts(candidate, installed, diagnostics);

  detectDiamondConflicts(candidate.dependencies.schemas, available.schemas, 'schema', diagnostics);
  detectDiamondConflicts(
    candidate.dependencies.functions,
    available.functions,
    'function',
    diagnostics,
  );

  resolveContractDeps(
    'schema',
    candidate.dependencies.schemas,
    available.schemas,
    resolved,
    diagnostics,
    'dependencies',
  );
  resolveContractDeps(
    'function',
    candidate.dependencies.functions,
    available.functions,
    resolved,
    diagnostics,
    'dependencies',
  );
  resolveContractDeps(
    'event',
    candidate.dependencies.events,
    available.events,
    resolved,
    diagnostics,
    'dependencies',
  );
  resolveContractDeps(
    'interface',
    candidate.dependencies.interfaces,
    available.interfaces,
    resolved,
    diagnostics,
    'dependencies',
  );

  resolveAppDeps(candidate, artifactDigest, installed, available, resolved, diagnostics);

  // Stable order for determinism.
  resolved.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return a.version < b.version ? -1 : a.version > b.version ? 1 : 0;
  });

  return {
    ok: !hasErrors(diagnostics),
    resolved,
    diagnostics,
  };
}
