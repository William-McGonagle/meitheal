/**
 * Runner-side function registry derived from the ACTIVE release snapshot.
 * Exact versions only at invoke time — dependency ranges are resolved against pins.
 */

import {
  PlatformError,
  compareVersions,
  isValidVersion,
  type Digest,
  type JsonValue,
} from '@meitheal/contracts';
import {
  satisfies,
  type AuthMode,
  type ManifestFunctionProvide,
  type ManifestGrantRequest,
} from '@meitheal/manifest';
import type { AppRegistry } from '@meitheal/adapter-sqlite';
import type { ReleaseAppPin, ReleaseSnapshot, ResolvedDependency } from '@meitheal/registry';
import type { ExecEffect } from '../exec/exec-ipc.js';
import { DEFAULT_FUNCTION_DEADLINE_MS, MAX_FUNCTION_DEADLINE_MS } from '../exec/exec-ipc.js';

export interface FunctionPermissionScope {
  /** Intersection of declared function access grants and the app's approved installation grants. */
  readonly allowedGrants: readonly ManifestGrantRequest[];
  readonly approvedInstallationGrants: readonly ManifestGrantRequest[];
  readonly declaredAccess: readonly ManifestGrantRequest[];
}

export interface FunctionRetryPolicy {
  /** True when the function may be safely retried / idempotency-keyed. */
  readonly idempotent: boolean;
  /** Automatic retries are never applied for external effects. */
  readonly allowAutomaticRetry: boolean;
}

export interface RegisteredFunction {
  readonly contractId: string;
  readonly version: string;
  readonly appId: string;
  readonly appVersion: string;
  readonly installationId: string;
  readonly artifactDigest: Digest;
  readonly releaseId: string;
  readonly inputSchema: { readonly [key: string]: JsonValue };
  readonly inputDigest: string;
  readonly outputSchema: { readonly [key: string]: JsonValue };
  readonly outputDigest: string;
  readonly errors: readonly string[];
  readonly requires: readonly { readonly id: string; readonly minProtocol?: string }[];
  readonly effects: readonly ExecEffect[];
  readonly permissionScope: FunctionPermissionScope;
  readonly retry: FunctionRetryPolicy;
  readonly deadline: { readonly defaultMs: number; readonly maxMs: number };
  readonly resolvedDependencies: readonly ResolvedDependency[];
  readonly dependencyFunctionRanges: readonly { readonly id: string; readonly range: string }[];
  /** Declared HTTP auth mode (ADR-0013). Absent ≡ `session`. */
  readonly authMode?: AuthMode;
}

export interface FunctionsRegistry {
  list(filter?: { appId?: string }): readonly RegisteredFunction[];
  get(contractId: string, version?: string): RegisteredFunction | undefined;
  /** Resolve a caller's version request (exact or range) against the active pin set. No wildcards. */
  resolveVersion(contractId: string, versionOrRange?: string): RegisteredFunction;
  refresh(): void;
  getActiveRelease(): ReleaseSnapshot | undefined;
  getInstallationId(appId: string): string | undefined;
}

function grantKey(g: ManifestGrantRequest): string {
  const fields =
    g.fields === undefined || g.fields === null ? '*' : [...g.fields].slice().sort().join(',');
  return `${g.resource}|${[...g.operations].slice().sort().join(',')}|${fields}`;
}

/** Intersect function-declared access with approved installation grants (resource+ops; fields ∩). */
export function intersectGrants(
  declared: readonly ManifestGrantRequest[],
  approved: readonly ManifestGrantRequest[],
): ManifestGrantRequest[] {
  const out: ManifestGrantRequest[] = [];
  for (const d of declared) {
    const matching = approved.filter((a) => a.resource === d.resource);
    if (matching.length === 0) continue;
    const ops = new Set<string>();
    for (const a of matching) {
      for (const op of a.operations) {
        if (d.operations.includes(op)) ops.add(op);
      }
    }
    if (ops.size === 0) continue;
    let fields: readonly string[] | null | undefined = d.fields;
    for (const a of matching) {
      if (fields === undefined) {
        if (a.fields !== undefined) fields = a.fields;
      } else if (fields === null) {
        if (a.fields !== undefined && a.fields !== null) fields = a.fields;
      } else if (a.fields !== undefined && a.fields !== null) {
        const set = new Set(a.fields);
        fields = fields.filter((f) => set.has(f));
      }
    }
    if (Array.isArray(fields) && fields.length === 0) continue;
    const grant: ManifestGrantRequest = {
      resource: d.resource,
      operations: [...ops].sort() as ManifestGrantRequest['operations'],
    };
    if (fields !== undefined) {
      out.push({ ...grant, fields });
    } else {
      out.push(grant);
    }
  }
  // Stable order
  return out.sort((a, b) => grantKey(a).localeCompare(grantKey(b)));
}

export function deriveEffects(fn: ManifestFunctionProvide): readonly ExecEffect[] {
  const effects = new Set<ExecEffect>();
  for (const g of fn.grants) {
    for (const op of g.operations) {
      if (op === 'read' || op === 'invoke') effects.add('read');
      if (op === 'create' || op === 'update' || op === 'delete' || op === 'admin') {
        effects.add('write');
      }
    }
  }
  for (const req of fn.requires) {
    if (req.id === 'http-outbound' || req.id === 'files') effects.add('external');
  }
  if (effects.size === 0) effects.add('read');
  return [...effects];
}

export function deriveRetryPolicy(effects: readonly ExecEffect[]): FunctionRetryPolicy {
  const hasExternal = effects.includes('external');
  const hasWrite = effects.includes('write');
  // Read-only / non-external functions are treated as idempotent-capable.
  // Write or external effects are never auto-retried and are not idempotent by default.
  const idempotent = !hasExternal && !hasWrite;
  return {
    idempotent,
    allowAutomaticRetry: idempotent && !hasExternal,
  };
}

function maxSatisfying(versions: readonly string[], range: string): string | undefined {
  if (range.includes('*') || range.includes('x') || range.includes('X') || range.includes('||')) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      'Wildcard or union version ranges are not allowed at invoke time',
      {
        details: { range },
      },
    );
  }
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

export function createFunctionsRegistry(options: {
  registry: AppRegistry;
  /** Resolve installation id for an app pin (from control DB). */
  resolveInstallationId: (appId: string, version: string) => string | undefined;
}): FunctionsRegistry {
  let cache: RegisteredFunction[] = [];
  let active: ReleaseSnapshot | undefined;

  const rebuild = (): void => {
    active = options.registry.getActiveRelease();
    const next: RegisteredFunction[] = [];
    if (!active) {
      cache = [];
      return;
    }
    for (const pin of active.apps) {
      if (pin.status !== 'active') continue;
      const published = options.registry.getVersion(pin.appId, pin.version);
      if (!published) continue;
      const installationId = options.resolveInstallationId(pin.appId, pin.version);
      if (!installationId) continue;
      for (const fn of published.manifest.provides.functions) {
        const effects = deriveEffects(fn);
        const allowedGrants = intersectGrants(fn.grants, pin.grantsApproved);
        next.push({
          contractId: fn.id,
          version: fn.version,
          appId: pin.appId,
          appVersion: pin.version,
          installationId,
          artifactDigest: pin.artifactDigest,
          releaseId: active.releaseId,
          inputSchema: fn.inputSchema,
          inputDigest: fn.inputDigest,
          outputSchema: fn.outputSchema,
          outputDigest: fn.outputDigest,
          errors: fn.errors,
          requires: fn.requires,
          effects,
          permissionScope: {
            allowedGrants,
            approvedInstallationGrants: pin.grantsApproved,
            declaredAccess: fn.grants,
          },
          retry: deriveRetryPolicy(effects),
          deadline: {
            defaultMs: DEFAULT_FUNCTION_DEADLINE_MS,
            maxMs: MAX_FUNCTION_DEADLINE_MS,
          },
          resolvedDependencies: pin.resolvedDependencies,
          dependencyFunctionRanges: published.manifest.dependencies.functions.map((d) => ({
            id: d.id,
            range: d.range,
          })),
          ...(fn.authMode !== undefined ? { authMode: fn.authMode } : {}),
        });
      }
    }
    cache = next.sort((a, b) =>
      a.contractId === b.contractId
        ? compareVersions(a.version, b.version)
        : a.contractId.localeCompare(b.contractId),
    );
  };

  rebuild();

  return {
    list(filter) {
      rebuild();
      if (filter?.appId === undefined) return cache;
      return cache.filter((f) => f.appId === filter.appId);
    },
    get(contractId, version) {
      rebuild();
      if (version !== undefined) {
        return cache.find((f) => f.contractId === contractId && f.version === version);
      }
      const matches = cache.filter((f) => f.contractId === contractId);
      if (matches.length === 0) return undefined;
      return matches.reduce((best, cur) =>
        compareVersions(cur.version, best.version) > 0 ? cur : best,
      );
    },
    resolveVersion(contractId, versionOrRange) {
      rebuild();
      const matches = cache.filter((f) => f.contractId === contractId);
      if (matches.length === 0) {
        throw new PlatformError('NOT_FOUND', `Function not found: ${contractId}`);
      }
      if (versionOrRange === undefined) {
        return matches.reduce((best, cur) =>
          compareVersions(cur.version, best.version) > 0 ? cur : best,
        );
      }
      if (isValidVersion(versionOrRange)) {
        const exact = matches.find((f) => f.version === versionOrRange);
        if (!exact) {
          throw new PlatformError(
            'NOT_FOUND',
            `Function version not found: ${contractId}@${versionOrRange}`,
          );
        }
        return exact;
      }
      const resolved = maxSatisfying(
        matches.map((m) => m.version),
        versionOrRange,
      );
      if (resolved === undefined) {
        throw new PlatformError(
          'NOT_FOUND',
          `No function version satisfies ${contractId}@${versionOrRange}`,
        );
      }
      return matches.find((m) => m.version === resolved)!;
    },
    refresh: rebuild,
    getActiveRelease: () => {
      rebuild();
      return active;
    },
    getInstallationId(appId) {
      rebuild();
      const pin = active?.apps.find((a) => a.appId === appId && a.status === 'active');
      if (!pin) return undefined;
      return options.resolveInstallationId(appId, pin.version);
    },
  };
}

export function pinHasFunctionDependency(
  callerPin: ReleaseAppPin,
  contractId: string,
  exactVersion: string,
  declaredRanges: readonly { readonly id: string; readonly range: string }[],
): boolean {
  const dep = declaredRanges.find((d) => d.id === contractId);
  if (!dep) return false;
  try {
    return satisfies(exactVersion, dep.range);
  } catch {
    return false;
  }
}

export function hasInvocationGrant(
  approved: readonly ManifestGrantRequest[],
  contractId: string,
): boolean {
  const resource = `function/${contractId}`;
  return approved.some(
    (g) =>
      (g.resource === resource || g.resource === 'function/*') && g.operations.includes('invoke'),
  );
}
