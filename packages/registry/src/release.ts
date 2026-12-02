import { PlatformError, type Digest } from '@meitheal/contracts';
import type { ManifestGrantRequest } from '@meitheal/manifest';
import { digestOf, stripDigestField } from './digest.js';
import { DEFAULT_ENVIRONMENT } from './limits.js';
import type {
  ApprovedPlan,
  InstallPlan,
  ReleaseAppPin,
  ReleaseDiff,
  ReleaseSnapshot,
  ResolvedDependency,
  SchemaStateForRollback,
} from './types.js';

function pinFromPlan(
  plan: InstallPlan,
  approval: ApprovedPlan['approval'],
  configDigest: Digest | null,
  status: 'active' | 'disabled',
): ReleaseAppPin {
  const grantsApproved: ManifestGrantRequest[] = [
    ...plan.grants
      .filter((g) => !g.needsApproval)
      .map((g) => {
        const r: ManifestGrantRequest = {
          resource: g.resource,
          operations: g.operations as ManifestGrantRequest['operations'],
        };
        if (g.fields !== undefined) return { ...r, fields: g.fields };
        return r;
      }),
    ...approval.approvedGrants,
  ];
  // Dedupe by resource+ops
  const seen = new Set<string>();
  const unique: ManifestGrantRequest[] = [];
  for (const g of grantsApproved) {
    const key = `${g.resource}|${[...g.operations].sort().join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(g);
  }
  unique.sort((a, b) => a.resource.localeCompare(b.resource));

  const schemaDeployments = plan.schemaDeployments
    .filter((d) => !d.blocked)
    .map((d) => ({
      schemaId: d.schemaId,
      version: d.toVersion,
      digest: d.toDigest,
      databaseAlias: d.databaseAlias,
      databaseId: d.databaseId,
    }))
    .sort((a, b) =>
      `${a.schemaId}:${a.databaseAlias}`.localeCompare(`${b.schemaId}:${b.databaseAlias}`),
    );

  return {
    appId: plan.appId,
    version: plan.version,
    artifactDigest: plan.artifactDigest,
    manifestDigest: plan.manifestDigest,
    resolvedDependencies: plan.resolvedDependencies as readonly ResolvedDependency[],
    grantsApproved: unique,
    configDigest,
    schemaDeployments,
    status,
  };
}

/**
 * Compute a new immutable release snapshot by applying an approved plan
 * onto the active snapshot (or an empty baseline).
 */
export async function applyPlanToSnapshot(input: {
  readonly releaseId: string;
  readonly active: ReleaseSnapshot | null;
  readonly approved: ApprovedPlan;
  readonly configDigest?: Digest | null;
  readonly createdAt: string;
  readonly environment?: string;
}): Promise<ReleaseSnapshot> {
  const { releaseId, active, approved, createdAt } = input;
  if (typeof releaseId !== 'string' || releaseId.length === 0) {
    throw new PlatformError('VALIDATION_FAILED', 'releaseId is required');
  }
  const environment =
    input.environment ?? active?.environment ?? approved.plan.environment ?? DEFAULT_ENVIRONMENT;
  const plan = approved.plan;
  const existing = active?.apps ?? [];
  let nextApps: ReleaseAppPin[];

  if (plan.kind === 'uninstall') {
    nextApps = existing.filter((a) => a.appId !== plan.appId).map((a) => ({ ...a }));
    // Preserve data: do not delete schema deployments from other apps.
  } else if (plan.kind === 'cleanup') {
    // Cleanup does not alter the release app list by itself; runner executes separately.
    nextApps = existing.map((a) => ({ ...a }));
  } else {
    const pin = pinFromPlan(plan, approved.approval, input.configDigest ?? null, 'active');
    const without = existing.filter((a) => a.appId !== plan.appId);
    nextApps = [...without, pin].sort((a, b) => a.appId.localeCompare(b.appId));
  }

  const draft: Omit<ReleaseSnapshot, 'digest'> = {
    releaseVersion: 1,
    releaseId,
    environment,
    apps: nextApps,
    parentReleaseId: active?.releaseId ?? null,
    planDigest: plan.digest,
    createdAt,
  };
  const digest = await digestOf(stripDigestField(draft));
  return { ...draft, digest };
}

export function diffReleases(from: ReleaseSnapshot, to: ReleaseSnapshot): ReleaseDiff {
  const fromMap = new Map(from.apps.map((a) => [a.appId, a]));
  const toMap = new Map(to.apps.map((a) => [a.appId, a]));
  const added: ReleaseAppPin[] = [];
  const removed: ReleaseAppPin[] = [];
  const upgraded: {
    appId: string;
    from: ReleaseAppPin;
    to: ReleaseAppPin;
  }[] = [];
  const unchanged: ReleaseAppPin[] = [];

  for (const [id, pin] of toMap) {
    const prev = fromMap.get(id);
    if (prev === undefined) {
      added.push(pin);
    } else if (prev.version !== pin.version || prev.artifactDigest !== pin.artifactDigest) {
      upgraded.push({ appId: id, from: prev, to: pin });
    } else {
      unchanged.push(pin);
    }
  }
  for (const [id, pin] of fromMap) {
    if (!toMap.has(id)) removed.push(pin);
  }

  added.sort((a, b) => a.appId.localeCompare(b.appId));
  removed.sort((a, b) => a.appId.localeCompare(b.appId));
  upgraded.sort((a, b) => a.appId.localeCompare(b.appId));
  unchanged.sort((a, b) => a.appId.localeCompare(b.appId));
  return { added, removed, upgraded, unchanged };
}

/**
 * Rollback is allowed only when prior contracts remain compatible:
 * schemas deployed still satisfy the old release's pinned contract versions
 * (via adapter or identical versions), and no breaking removal is required.
 */
export function isRollbackCompatible(
  from: ReleaseSnapshot,
  to: ReleaseSnapshot,
  schemaState: SchemaStateForRollback,
): { readonly ok: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  // `from` is current active; `to` is the older target.
  if (to.releaseId === from.releaseId) {
    return { ok: false, reasons: ['target release is the same as the current release'] };
  }

  // Every schema pin in `to` must still be satisfiable by current schema state.
  for (const app of to.apps) {
    for (const pin of app.schemaDeployments) {
      const hit = schemaState.deployments.find(
        (d) =>
          d.schemaId === pin.schemaId && d.databaseAlias === pin.databaseAlias && d.satisfiesPrior,
      );
      if (hit === undefined) {
        reasons.push(
          `schema "${pin.schemaId}"@${pin.version} on "${pin.databaseAlias}" is not satisfied for rollback`,
        );
        continue;
      }
      // Identical version or adapter-compatible (caller sets satisfiesPrior).
      if (hit.version !== pin.version && !hit.satisfiesPrior) {
        reasons.push(
          `schema "${pin.schemaId}" active ${hit.version} does not satisfy prior ${pin.version}`,
        );
      }
    }
  }

  // Breaking removal: apps present only in `from` that introduced schema contracts
  // whose removal would break `to` are fine (disable semantics). Refuse when a
  // schema pin required by `to` was replaced by a breaking newer deployment
  // that cannot adapt back.
  for (const d of schemaState.deployments) {
    if (!d.satisfiesPrior) {
      const needed = to.apps.some((a) =>
        a.schemaDeployments.some(
          (p) => p.schemaId === d.schemaId && p.databaseAlias === d.databaseAlias,
        ),
      );
      if (needed) {
        reasons.push(
          `breaking removal/incompatibility for schema "${d.schemaId}" on "${d.databaseAlias}"`,
        );
      }
    }
  }

  return { ok: reasons.length === 0, reasons };
}

/** Canonical JSON digest helper for an already-built snapshot payload without digest. */
export async function releaseSnapshotDigest(
  snapshot: Omit<ReleaseSnapshot, 'digest'> | ReleaseSnapshot,
): Promise<Digest> {
  return digestOf(stripDigestField(snapshot));
}
