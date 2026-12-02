import { PlatformError, type Digest } from '@meitheal/contracts';
import {
  grantsCover,
  manifestDigest,
  type AppManifest,
  type ManifestGrantRequest,
} from '@meitheal/manifest';
import { diffSchemas, type ChangeClassification, type SchemaIR } from '@meitheal/schema';
import {
  DEFAULT_UI_PROTOCOL_VERSION,
  checkComposition,
  checkUninstallComposition,
  type CompositionApp,
} from './composition.js';
import { diagnostic, hasErrors, pushDiagnostic } from './diagnostics.js';
import { digestOf, stripDigestField } from './digest.js';
import { DEFAULT_ENVIRONMENT } from './limits.js';
import { resolveInstall } from './resolve.js';
import type {
  ApprovedPlan,
  AvailableContracts,
  CapabilityPlanStatus,
  GrantDiffEntry,
  InstallPlan,
  InstalledApp,
  PlanApproval,
  PlanKind,
  ProposedSchemaDeployment,
  SchemaApprovalRef,
  RegistryDiagnostic,
  RequiredConfigKey,
  ResolveInstallResult,
  WorkspaceContext,
} from './types.js';

export interface PlanInstallInput {
  readonly candidate: AppManifest;
  readonly artifactDigest: Digest;
  readonly installed: readonly InstalledApp[];
  readonly available: AvailableContracts;
  readonly workspace: WorkspaceContext;
  readonly parentReleaseId?: string;
  readonly sourceDigest?: string;
}

export interface PlanResult {
  readonly ok: boolean;
  readonly plan: InstallPlan | null;
  readonly diagnostics: readonly RegistryDiagnostic[];
  readonly resolution: ResolveInstallResult;
}

function grantKey(g: ManifestGrantRequest): string {
  const fields = g.fields === undefined || g.fields === null ? '' : [...g.fields].sort().join(',');
  return `${g.resource}|${[...g.operations].sort().join(',')}|${fields}`;
}

function diffGrants(
  requested: readonly ManifestGrantRequest[],
  currentlyGranted: readonly ManifestGrantRequest[],
  autoApproveExisting: boolean,
): GrantDiffEntry[] {
  const out: GrantDiffEntry[] = [];
  for (const req of requested) {
    const fieldsProp = req.fields !== undefined ? { fields: req.fields } : {};
    if (!autoApproveExisting) {
      out.push({
        resource: req.resource,
        operations: [...req.operations],
        needsApproval: true,
        ...fieldsProp,
      });
      continue;
    }
    // Upgrade: already-granted ops do not need re-approval; NEW ones do.
    const missingOps = req.operations.filter(
      (op) =>
        !currentlyGranted.some((g) => g.resource === req.resource && g.operations.includes(op)),
    );
    const kept = req.operations.filter((op) => !missingOps.includes(op));
    if (kept.length > 0) {
      out.push({
        resource: req.resource,
        operations: kept,
        needsApproval: false,
        ...fieldsProp,
      });
    }
    if (missingOps.length > 0) {
      out.push({
        resource: req.resource,
        operations: missingOps,
        needsApproval: true,
        ...fieldsProp,
      });
    }
  }
  out.sort((a, b) =>
    grantKey(a as ManifestGrantRequest).localeCompare(grantKey(b as ManifestGrantRequest)),
  );
  return out;
}

function configKeys(manifest: AppManifest): RequiredConfigKey[] {
  return manifest.configuration
    .filter((c) => c.required && c.default === undefined)
    .map((c) => ({
      key: c.key,
      type: c.type,
      secret: c.secret,
      required: c.required,
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function capabilityStatuses(
  manifest: AppManifest,
  workspace: WorkspaceContext,
): CapabilityPlanStatus[] {
  const byId = new Map(workspace.runtimeCapabilities.map((c) => [c.id, c]));
  return manifest.requires.map((req) => {
    const cap = byId.get(req.id);
    if (cap === undefined) {
      const s: CapabilityPlanStatus = {
        id: req.id,
        supported: false,
        status: 'missing',
      };
      if (req.minProtocol !== undefined) {
        (s as { minProtocol?: string }).minProtocol = req.minProtocol;
      }
      return s;
    }
    const supported = cap.status === 'available' || cap.status === 'simulated';
    const s: CapabilityPlanStatus = {
      id: req.id,
      supported,
      status: cap.status,
    };
    if (req.minProtocol !== undefined) {
      (s as { minProtocol?: string }).minProtocol = req.minProtocol;
    }
    return s;
  });
}

function findCatalogDefinition(
  workspace: WorkspaceContext,
  schemaId: string,
  version: string,
): SchemaIR | undefined {
  const hit = workspace.schemaCatalog.find((e) => e.schemaId === schemaId && e.version === version);
  return hit?.definition;
}

function proposeSchemaDeployments(
  candidate: AppManifest,
  workspace: WorkspaceContext,
  diagnostics: RegistryDiagnostic[],
): {
  deployments: ProposedSchemaDeployment[];
  migrations: InstallPlan['requiredMigrations'];
} {
  const deployments: ProposedSchemaDeployment[] = [];
  const migrations: {
    schemaId: string;
    fromVersion: string;
    toVersion: string;
    databaseAlias: string;
  }[] = [];

  for (const provided of candidate.provides.schemas) {
    const catalog = workspace.schemaCatalog.filter((e) => e.schemaId === provided.id);
    const toDef =
      catalog.find((e) => e.version === provided.version)?.definition ??
      findCatalogDefinition(workspace, provided.id, provided.version);

    // Bindings: use catalog entries that declare bindings for this schema id.
    const bindingSources =
      catalog.length > 0
        ? catalog.flatMap((e) => e.bindings.map((b) => ({ entry: e, binding: b })))
        : [];

    if (bindingSources.length === 0) {
      // New schema with no existing binding — still propose a deployment placeholder
      // if the app provides it (runner binds later). Classification is 'safe' for create.
      deployments.push({
        schemaId: provided.id,
        fromVersion: null,
        toVersion: provided.version,
        toDigest: provided.digest,
        databaseAlias: provided.id.split('.')[0] ?? provided.id,
        databaseId: '',
        classification: 'safe',
        requiredMappings: [],
        blocked: false,
        needsApproval: true,
      });
      continue;
    }

    const seen = new Set<string>();
    for (const { binding } of bindingSources) {
      const key = `${binding.databaseAlias}:${provided.id}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const fromVersion = binding.activeVersion ?? null;
      const fromDef = binding.activeDefinition;
      let classification: ChangeClassification = 'safe';
      const requiredMappings: {
        path: string;
        code: string;
        reason: string;
      }[] = [];

      if (fromVersion !== null && fromDef !== undefined && toDef !== undefined) {
        if (fromVersion === provided.version) {
          classification = 'safe';
        } else {
          const diff = diffSchemas(fromDef, toDef);
          const ranks: Record<ChangeClassification, number> = {
            safe: 0,
            'needs-mapping': 1,
            breaking: 2,
          };
          for (const change of diff.changes) {
            if (ranks[change.classification] > ranks[classification]) {
              classification = change.classification;
            }
            if (change.classification === 'needs-mapping') {
              requiredMappings.push({
                path: change.path,
                code: change.code,
                reason: change.preview,
              });
            }
          }
        }
      } else if (fromVersion !== null && fromVersion !== provided.version && toDef === undefined) {
        classification = 'needs-mapping';
        pushDiagnostic(
          diagnostics,
          diagnostic(
            'NEEDS_MAPPING',
            `schemas.${provided.id}`,
            `schema "${provided.id}" ${fromVersion} → ${provided.version}: definition unavailable for diff`,
            'warning',
          ),
        );
      }

      const blocked = classification === 'breaking';
      if (blocked) {
        pushDiagnostic(
          diagnostics,
          diagnostic(
            'BREAKING_SCHEMA',
            `schemas.${provided.id}.${binding.databaseAlias}`,
            `breaking schema change for "${provided.id}" on database "${binding.databaseAlias}" blocks the plan`,
            'error',
            {
              schemaId: provided.id,
              fromVersion: fromVersion ?? '',
              toVersion: provided.version,
              databaseAlias: binding.databaseAlias,
            },
          ),
        );
      }

      deployments.push({
        schemaId: provided.id,
        fromVersion,
        toVersion: provided.version,
        toDigest: provided.digest,
        databaseAlias: binding.databaseAlias,
        databaseId: binding.databaseId,
        classification,
        requiredMappings,
        blocked,
        needsApproval: fromVersion !== provided.version,
      });

      if (fromVersion !== null && fromVersion !== provided.version && !blocked) {
        migrations.push({
          schemaId: provided.id,
          fromVersion,
          toVersion: provided.version,
          databaseAlias: binding.databaseAlias,
        });
      }
    }
  }

  deployments.sort((a, b) => {
    const k = `${a.schemaId}:${a.databaseAlias}`.localeCompare(`${b.schemaId}:${b.databaseAlias}`);
    return k;
  });
  migrations.sort((a, b) =>
    `${a.schemaId}:${a.databaseAlias}`.localeCompare(`${b.schemaId}:${b.databaseAlias}`),
  );
  return { deployments, migrations };
}

async function buildPlan(
  kind: PlanKind,
  input: PlanInstallInput,
  currentlyGranted: readonly ManifestGrantRequest[],
  autoApproveExisting: boolean,
): Promise<PlanResult> {
  const diagnostics: RegistryDiagnostic[] = [];
  const resolution = resolveInstall({
    candidate: input.candidate,
    artifactDigest: input.artifactDigest,
    installed: input.installed,
    available: input.available,
    workspace: input.workspace,
  });
  for (const d of resolution.diagnostics) pushDiagnostic(diagnostics, d);

  // Composition (Phase 11): extension targets, slot compatibility, contract evolution — all before
  // activation. Runs against the post-change world (candidate replaces any installed version).
  const previous = input.installed.find((a) => a.appId === input.candidate.id);
  const compositionApps: CompositionApp[] = [
    ...input.installed
      .filter((a) => a.appId !== input.candidate.id)
      .map((a) => ({ appId: a.appId, version: a.version, manifest: a.manifest, status: a.status })),
    {
      appId: input.candidate.id,
      version: input.candidate.version,
      manifest: input.candidate,
      status: 'active' as const,
    },
  ];
  for (const d of checkComposition({
    apps: compositionApps,
    ...(kind === 'upgrade' && previous !== undefined ? { previous: previous.manifest } : {}),
    candidate: input.candidate,
    uiProtocolVersion: input.workspace.uiProtocolVersion ?? DEFAULT_UI_PROTOCOL_VERSION,
  })) {
    pushDiagnostic(diagnostics, d);
  }

  const grants = diffGrants(input.candidate.grants, currentlyGranted, autoApproveExisting);
  const { deployments, migrations } = proposeSchemaDeployments(
    input.candidate,
    input.workspace,
    diagnostics,
  );
  const configuration = configKeys(input.candidate);
  const capabilities = capabilityStatuses(input.candidate, input.workspace);
  const mDigest = await manifestDigest(input.candidate);
  const environment = input.workspace.environment ?? DEFAULT_ENVIRONMENT;

  const trust: InstallPlan['trust'] = {
    artifactDigest: input.artifactDigest,
  };
  if (input.sourceDigest !== undefined) {
    (trust as { sourceDigest?: string }).sourceDigest = input.sourceDigest;
  }

  const draft: Omit<InstallPlan, 'digest'> & { digest?: Digest } = {
    planVersion: 1,
    kind,
    appId: input.candidate.id,
    version: input.candidate.version,
    artifactDigest: input.artifactDigest,
    manifestDigest: mDigest,
    resolvedDependencies: resolution.resolved,
    grants,
    schemaDeployments: deployments,
    requiredMigrations: migrations,
    configuration,
    capabilities,
    trust,
    environment,
  };
  if (input.parentReleaseId !== undefined) {
    (draft as { parentReleaseId?: string }).parentReleaseId = input.parentReleaseId;
  }

  const digest = await digestOf(stripDigestField(draft));
  (trust as { planDigest?: Digest }).planDigest = digest;
  const plan: InstallPlan = { ...draft, digest, trust: { ...trust, planDigest: digest } };

  if (hasErrors(diagnostics) || deployments.some((d) => d.blocked)) {
    if (!diagnostics.some((d) => d.code === 'BREAKING_SCHEMA' || d.code === 'PLAN_BLOCKED')) {
      // resolution errors already present
    }
    return { ok: false, plan: null, diagnostics, resolution };
  }

  return { ok: true, plan, diagnostics, resolution };
}

/** Produce an immutable install plan for a new app. All grants need approval. */
export async function planInstall(input: PlanInstallInput): Promise<PlanResult> {
  if (input === null || typeof input !== 'object') {
    throw new PlatformError('VALIDATION_FAILED', 'planInstall input must be an object');
  }
  return buildPlan('install', input, [], false);
}

/** Produce an upgrade plan. NEW grants are listed as needsApproval; never auto-granted. */
export async function planUpgrade(input: PlanInstallInput): Promise<PlanResult> {
  if (input === null || typeof input !== 'object') {
    throw new PlatformError('VALIDATION_FAILED', 'planUpgrade input must be an object');
  }
  const existing = input.installed.find(
    (a) => a.appId === input.candidate.id && a.status !== 'disabled',
  );
  if (existing === undefined) {
    return {
      ok: false,
      plan: null,
      diagnostics: [
        diagnostic(
          'VALIDATION_FAILED',
          `apps.${input.candidate.id}`,
          `cannot upgrade: app "${input.candidate.id}" is not installed`,
        ),
      ],
      resolution: { ok: false, resolved: [], diagnostics: [] },
    };
  }
  return buildPlan('upgrade', input, existing.grants, true);
}

/**
 * Uninstall/disable plan: release without the app; no schema/data deletion.
 * Cleanup is a separate explicit plan kind.
 */
export async function planUninstall(input: {
  readonly appId: string;
  readonly installed: readonly InstalledApp[];
  readonly workspace: WorkspaceContext;
  readonly parentReleaseId?: string;
}): Promise<PlanResult> {
  const app = input.installed.find((a) => a.appId === input.appId && a.status !== 'disabled');
  if (app === undefined) {
    return {
      ok: false,
      plan: null,
      diagnostics: [
        diagnostic(
          'VALIDATION_FAILED',
          `apps.${input.appId}`,
          `cannot uninstall: app "${input.appId}" is not installed`,
        ),
      ],
      resolution: { ok: false, resolved: [], diagnostics: [] },
    };
  }
  const environment = input.workspace.environment ?? DEFAULT_ENVIRONMENT;
  const compositionWarnings = checkUninstallComposition(
    input.installed.map((a) => ({
      appId: a.appId,
      version: a.version,
      manifest: a.manifest,
      status: a.status,
    })),
    app.appId,
  );
  const draft: Omit<InstallPlan, 'digest'> = {
    planVersion: 1,
    kind: 'uninstall',
    appId: app.appId,
    version: app.version,
    artifactDigest: app.artifactDigest,
    manifestDigest: (await manifestDigest(app.manifest)) as Digest,
    resolvedDependencies: [],
    grants: [],
    schemaDeployments: [],
    requiredMigrations: [],
    configuration: [],
    capabilities: [],
    trust: { artifactDigest: app.artifactDigest },
    environment,
    ...(input.parentReleaseId !== undefined ? { parentReleaseId: input.parentReleaseId } : {}),
  };
  const digest = await digestOf(stripDigestField(draft));
  const plan: InstallPlan = {
    ...draft,
    digest,
    trust: { ...draft.trust, planDigest: digest },
  };
  return {
    ok: true,
    plan,
    diagnostics: compositionWarnings,
    resolution: { ok: true, resolved: [], diagnostics: [] },
  };
}

/** Cleanup plan: explicit audited data/schema removal (never implied by uninstall). */
export async function planCleanup(input: {
  readonly appId: string;
  readonly artifactDigest: Digest;
  readonly version: string;
  readonly workspace: WorkspaceContext;
  readonly parentReleaseId?: string;
}): Promise<PlanResult> {
  const environment = input.workspace.environment ?? DEFAULT_ENVIRONMENT;
  const draft: Omit<InstallPlan, 'digest'> = {
    planVersion: 1,
    kind: 'cleanup',
    appId: input.appId,
    version: input.version,
    artifactDigest: input.artifactDigest,
    manifestDigest: input.artifactDigest,
    resolvedDependencies: [],
    grants: [],
    schemaDeployments: [],
    requiredMigrations: [],
    configuration: [],
    capabilities: [],
    trust: { artifactDigest: input.artifactDigest },
    environment,
    ...(input.parentReleaseId !== undefined ? { parentReleaseId: input.parentReleaseId } : {}),
  };
  const digest = await digestOf(stripDigestField(draft));
  const plan: InstallPlan = {
    ...draft,
    digest,
    trust: { ...draft.trust, planDigest: digest },
  };
  return {
    ok: true,
    plan,
    diagnostics: [],
    resolution: { ok: true, resolved: [], diagnostics: [] },
  };
}

function sameGrantSet(
  a: readonly ManifestGrantRequest[],
  b: readonly ManifestGrantRequest[],
): boolean {
  if (a.length !== b.length) return false;
  const keysA = a.map(grantKey).sort();
  const keysB = b.map(grantKey).sort();
  return keysA.every((k, i) => k === keysB[i]);
}

function schemaApprovalKey(ref: {
  readonly schemaId: string;
  readonly toVersion: string;
  readonly databaseAlias: string;
}): string {
  return `${ref.schemaId}\u0000${ref.toVersion}\u0000${ref.databaseAlias}`;
}

/** Schema deployments in a plan that require independent owner approval (04.06). */
export function schemasNeedingApproval(plan: InstallPlan): readonly SchemaApprovalRef[] {
  return plan.schemaDeployments
    .filter((d) => d.needsApproval && !d.blocked)
    .map((d) => ({
      schemaId: d.schemaId,
      toVersion: d.toVersion,
      databaseAlias: d.databaseAlias,
    }));
}

/**
 * Approve a plan. Approval must reference the plan digest, trusted artifact digest,
 * the set of approved grants, AND the set of approved schema deployments. Grant
 * approval never implies schema approval (04.06).
 */
export function approvePlan(plan: InstallPlan, approval: PlanApproval): ApprovedPlan {
  if (plan === null || typeof plan !== 'object') {
    throw new PlatformError('VALIDATION_FAILED', 'plan is required');
  }
  if (approval === null || typeof approval !== 'object') {
    throw new PlatformError('VALIDATION_FAILED', 'approval is required');
  }
  if (approval.planDigest !== plan.digest) {
    throw new PlatformError('CONFLICT', 'approval planDigest does not match plan', {
      details: { expected: plan.digest, got: approval.planDigest },
    });
  }
  if (approval.artifactDigest !== plan.artifactDigest) {
    throw new PlatformError('CONFLICT', 'approval artifactDigest does not match plan artifact', {
      details: { expected: plan.artifactDigest, got: approval.artifactDigest },
    });
  }

  const needing = plan.grants.filter((g) => g.needsApproval);
  const asRequests: ManifestGrantRequest[] = needing.map((g) => {
    const r: ManifestGrantRequest = {
      resource: g.resource,
      operations: g.operations as ManifestGrantRequest['operations'],
    };
    if (g.fields !== undefined) {
      return { ...r, fields: g.fields };
    }
    return r;
  });

  // Approval must cover every needsApproval grant (exact set or a covering set).
  if (!grantsCover(approval.approvedGrants, asRequests)) {
    throw new PlatformError(
      'CONFLICT',
      'approval grants do not cover all grants that needApproval',
      {
        details: {
          needed: asRequests.map(grantKey),
          approved: approval.approvedGrants.map(grantKey),
        },
      },
    );
  }

  // Reject approvals that invent unrelated grants not in the plan at all.
  for (const g of approval.approvedGrants) {
    const inPlan = plan.grants.some(
      (p) => p.resource === g.resource && g.operations.every((op) => p.operations.includes(op)),
    );
    if (!inPlan && !sameGrantSet([g], [])) {
      // Allow approving a subset; reject grants for resources not in the plan.
      const resourceInPlan = plan.grants.some((p) => p.resource === g.resource);
      if (!resourceInPlan) {
        throw new PlatformError(
          'CONFLICT',
          `approval includes grant for resource "${g.resource}" not present in the plan`,
        );
      }
    }
  }

  const approvedSchemas = approval.approvedSchemas ?? [];
  if (!Array.isArray(approvedSchemas)) {
    throw new PlatformError('VALIDATION_FAILED', 'approvedSchemas must be an array');
  }
  const needingSchemas = schemasNeedingApproval(plan);
  const approvedKeys = new Set(approvedSchemas.map(schemaApprovalKey));
  const missingSchemas = needingSchemas.filter((s) => !approvedKeys.has(schemaApprovalKey(s)));
  if (missingSchemas.length > 0) {
    throw new PlatformError(
      'CONFLICT',
      'approval schemas do not cover all schema deployments that needApproval',
      {
        details: {
          needed: needingSchemas.map(schemaApprovalKey),
          approved: approvedSchemas.map(schemaApprovalKey),
          missing: missingSchemas.map(schemaApprovalKey),
        },
      },
    );
  }
  // Reject schema approvals that invent deployments not in the plan.
  for (const s of approvedSchemas) {
    const inPlan = plan.schemaDeployments.some(
      (d) =>
        d.schemaId === s.schemaId &&
        d.toVersion === s.toVersion &&
        d.databaseAlias === s.databaseAlias,
    );
    if (!inPlan) {
      throw new PlatformError(
        'CONFLICT',
        `approval includes schema "${s.schemaId}@${s.toVersion}" for database "${s.databaseAlias}" not present in the plan`,
      );
    }
  }

  return {
    plan,
    approval: {
      ...approval,
      approvedSchemas,
    },
  };
}
