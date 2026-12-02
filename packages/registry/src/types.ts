import type { Digest, JsonValue } from '@meitheal/contracts';
import type { AppManifest, ManifestGrantRequest, CapabilityRequirement } from '@meitheal/manifest';
import type { ChangeClassification, SchemaIR } from '@meitheal/schema';

/** An app already present in the workspace (at most one live version per app id). */
export interface InstalledApp {
  readonly appId: string;
  readonly version: string;
  readonly artifactDigest: Digest;
  readonly manifest: AppManifest;
  /** Currently approved grants for this installation (subject kind installation). */
  readonly grants: readonly ManifestGrantRequest[];
  readonly installationId: string;
  readonly configDigest?: Digest;
  readonly status: 'active' | 'disabled';
}

/** Contract versions discoverable for resolution (published schemas + other apps' provides). */
export interface AvailableContractVersion {
  readonly id: string;
  readonly version: string;
  readonly digest?: string;
  /** Providing app, when the contract is app-owned (functions/events/interfaces). */
  readonly providerAppId?: string;
  readonly providerVersion?: string;
  /**
   * Interface contracts only: ranges of OLDER contract versions this version bridges with a declared
   * adapter, so extensions written for those ranges still resolve (Phase 11).
   */
  readonly adapterFrom?: readonly string[];
}

export interface AvailableAppVersion {
  readonly appId: string;
  readonly version: string;
  readonly artifactDigest: Digest;
  readonly manifest: AppManifest;
}

export interface AvailableContracts {
  readonly schemas: readonly AvailableContractVersion[];
  readonly functions: readonly AvailableContractVersion[];
  readonly events: readonly AvailableContractVersion[];
  readonly interfaces: readonly AvailableContractVersion[];
  /** Published app versions that may satisfy `dependencies.apps` ranges. */
  readonly apps: readonly AvailableAppVersion[];
}

export interface RuntimeCapabilityStatus {
  readonly id: string;
  readonly status: 'available' | 'simulated' | 'unavailable';
  readonly protocolVersion?: string;
}

export interface SchemaBindingState {
  readonly databaseAlias: string;
  readonly databaseId: string;
  /** Currently active deployed schema version for this binding, if any. */
  readonly activeVersion?: string;
  readonly activeDigest?: string;
  readonly activeDefinition?: SchemaIR;
}

export interface SchemaCatalogEntry {
  readonly schemaId: string;
  readonly version: string;
  readonly digest: string;
  readonly definition: SchemaIR;
  readonly bindings: readonly SchemaBindingState[];
}

export interface WorkspaceContext {
  readonly runtimeCapabilities: readonly RuntimeCapabilityStatus[];
  readonly sdkVersion: string;
  /** UI protocol version the runner serves; contributions declare the range they were authored for. */
  readonly uiProtocolVersion?: string;
  readonly schemaCatalog: readonly SchemaCatalogEntry[];
  readonly environment?: string;
}

export type ResolvedDependencyKind =
  'app' | 'schema' | 'function' | 'event' | 'interface' | 'capability' | 'sdk';

export interface ResolvedDependency {
  readonly kind: ResolvedDependencyKind;
  readonly id: string;
  readonly range: string;
  readonly version: string;
  readonly digest?: string;
  readonly providerAppId?: string;
  readonly optional: boolean;
}

export type RegistryDiagnosticCode =
  | 'MISSING_DEPENDENCY'
  | 'INCOMPATIBLE_RANGE'
  | 'DEPENDENCY_CYCLE'
  | 'ROUTE_CONFLICT'
  | 'CAPABILITY_UNAVAILABLE'
  | 'SDK_RANGE_UNSATISFIED'
  | 'MULTIPLE_APP_VERSIONS'
  | 'BREAKING_SCHEMA'
  | 'NEEDS_MAPPING'
  | 'VALIDATION_FAILED'
  | 'APPROVAL_MISMATCH'
  | 'PLAN_BLOCKED'
  | 'INTERFACE_INCOMPATIBLE'
  | 'REQUIRED_SLOT_REMOVED'
  | 'EXTENSION_TARGET_MISSING';

export interface RegistryDiagnostic {
  readonly code: RegistryDiagnosticCode;
  readonly path: string;
  readonly message: string;
  readonly severity: 'error' | 'warning';
  readonly details?: { readonly [key: string]: JsonValue };
}

export interface ResolveInstallInput {
  readonly candidate: AppManifest;
  readonly artifactDigest: Digest;
  readonly installed: readonly InstalledApp[];
  readonly available: AvailableContracts;
  readonly workspace: WorkspaceContext;
}

export interface ResolveInstallResult {
  readonly ok: boolean;
  readonly resolved: readonly ResolvedDependency[];
  readonly diagnostics: readonly RegistryDiagnostic[];
}

export interface GrantDiffEntry {
  readonly resource: string;
  readonly operations: readonly string[];
  readonly fields?: readonly string[] | null;
  /** Present on upgrade when the grant is newly requested vs currently approved. */
  readonly needsApproval: boolean;
}

export interface ProposedSchemaDeployment {
  readonly schemaId: string;
  readonly fromVersion: string | null;
  readonly toVersion: string;
  readonly toDigest: string;
  readonly databaseAlias: string;
  readonly databaseId: string;
  readonly classification: ChangeClassification;
  readonly requiredMappings: readonly {
    readonly path: string;
    readonly code: string;
    readonly reason: string;
  }[];
  readonly blocked: boolean;
  /**
   * True when this deployment changes (or first-publishes) a schema on a database.
   * Owner must approve these independently of grant approval (04.06).
   * No-ops (already at `toVersion`) are `false`.
   */
  readonly needsApproval: boolean;
}

/** Owner-approved schema deployment reference (independent of grant approval). */
export interface SchemaApprovalRef {
  readonly schemaId: string;
  readonly toVersion: string;
  readonly databaseAlias: string;
}

export interface RequiredConfigKey {
  readonly key: string;
  readonly type: string;
  readonly secret: boolean;
  readonly required: boolean;
}

export interface CapabilityPlanStatus {
  readonly id: string;
  readonly supported: boolean;
  readonly status: 'available' | 'simulated' | 'unavailable' | 'missing';
  readonly minProtocol?: string;
}

export interface TrustApprovalNeeded {
  readonly artifactDigest: Digest;
  readonly sourceDigest?: string;
  readonly planDigest?: Digest;
}

export type PlanKind = 'install' | 'upgrade' | 'uninstall' | 'cleanup';

export interface InstallPlan {
  readonly planVersion: 1;
  readonly kind: PlanKind;
  readonly appId: string;
  readonly version: string;
  readonly artifactDigest: Digest;
  readonly manifestDigest: Digest;
  readonly resolvedDependencies: readonly ResolvedDependency[];
  readonly grants: readonly GrantDiffEntry[];
  readonly schemaDeployments: readonly ProposedSchemaDeployment[];
  readonly requiredMigrations: readonly {
    readonly schemaId: string;
    readonly fromVersion: string;
    readonly toVersion: string;
    readonly databaseAlias: string;
  }[];
  readonly configuration: readonly RequiredConfigKey[];
  readonly capabilities: readonly CapabilityPlanStatus[];
  readonly trust: TrustApprovalNeeded;
  /** Canonical digest of this plan (excluding the digest field itself). */
  readonly digest: Digest;
  readonly environment: string;
  readonly parentReleaseId?: string;
}

export interface PlanApproval {
  readonly planDigest: Digest;
  readonly artifactDigest: Digest;
  readonly approvedGrants: readonly ManifestGrantRequest[];
  /**
   * Schema deployments the owner explicitly approved. Must cover every
   * `schemaDeployments` entry with `needsApproval: true`. Independent of
   * `approvedGrants` — approving grants never implies schema approval (04.06).
   */
  readonly approvedSchemas: readonly SchemaApprovalRef[];
  readonly approvedBy: string;
  readonly approvedAt: string;
}

export interface ApprovedPlan {
  readonly plan: InstallPlan;
  readonly approval: PlanApproval;
}

export interface ReleaseAppPin {
  readonly appId: string;
  readonly version: string;
  readonly artifactDigest: Digest;
  readonly manifestDigest: Digest;
  readonly resolvedDependencies: readonly ResolvedDependency[];
  readonly grantsApproved: readonly ManifestGrantRequest[];
  readonly configDigest: Digest | null;
  readonly schemaDeployments: readonly {
    readonly schemaId: string;
    readonly version: string;
    readonly digest: string;
    readonly databaseAlias: string;
    readonly databaseId: string;
  }[];
  readonly status: 'active' | 'disabled';
}

export interface ReleaseSnapshot {
  readonly releaseVersion: 1;
  readonly releaseId: string;
  readonly environment: string;
  readonly apps: readonly ReleaseAppPin[];
  readonly parentReleaseId: string | null;
  readonly planDigest: Digest | null;
  readonly digest: Digest;
  readonly createdAt: string;
}

export interface ReleaseDiff {
  readonly added: readonly ReleaseAppPin[];
  readonly removed: readonly ReleaseAppPin[];
  readonly upgraded: readonly {
    readonly appId: string;
    readonly from: ReleaseAppPin;
    readonly to: ReleaseAppPin;
  }[];
  readonly unchanged: readonly ReleaseAppPin[];
}

export interface SchemaStateForRollback {
  readonly deployments: readonly {
    readonly schemaId: string;
    readonly version: string;
    readonly digest: string;
    readonly databaseAlias: string;
    /** True when an adapter (or identical version) still satisfies this pin. */
    readonly satisfiesPrior: boolean;
  }[];
}

export type ActivationState =
  'planned' | 'migrating' | 'verified' | 'activated' | 'failed' | 'rolled_back';

export interface ActivationJournalEntry {
  readonly id: string;
  readonly releaseId: string;
  readonly fromReleaseId: string | null;
  readonly environment: string;
  readonly state: ActivationState;
  readonly planDigest: Digest | null;
  readonly detail: { readonly [key: string]: JsonValue } | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type { CapabilityRequirement };
