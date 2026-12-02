/**
 * `@meitheal/registry` — portable dependency resolution, install/upgrade plans,
 * release snapshots and activation state machine.
 *
 * Pure logic only: no Node built-ins, SQLite, or runner imports.
 * Persistence lives in `@meitheal/adapter-sqlite` (`createAppRegistry`).
 */

export {
  MAX_RESOLVED_DEPS,
  MAX_DIAGNOSTICS,
  MAX_APPS_IN_RELEASE,
  MAX_GRANTS_IN_PLAN,
  MAX_SCHEMA_DEPLOYMENTS,
  MAX_CYCLE_PATH,
  MAX_CONFIG_KEYS_IN_PLAN,
  DEFAULT_ENVIRONMENT,
} from './limits.js';

export type {
  InstalledApp,
  AvailableContractVersion,
  AvailableAppVersion,
  AvailableContracts,
  RuntimeCapabilityStatus,
  SchemaBindingState,
  SchemaCatalogEntry,
  WorkspaceContext,
  ResolvedDependencyKind,
  ResolvedDependency,
  RegistryDiagnosticCode,
  RegistryDiagnostic,
  ResolveInstallInput,
  ResolveInstallResult,
  GrantDiffEntry,
  ProposedSchemaDeployment,
  SchemaApprovalRef,
  RequiredConfigKey,
  CapabilityPlanStatus,
  TrustApprovalNeeded,
  PlanKind,
  InstallPlan,
  PlanApproval,
  ApprovedPlan,
  ReleaseAppPin,
  ReleaseSnapshot,
  ReleaseDiff,
  SchemaStateForRollback,
  ActivationState,
  ActivationJournalEntry,
} from './types.js';

export { diagnostic, pushDiagnostic, hasErrors } from './diagnostics.js';
export { digestOf, stripDigestField, canonicalJson } from './digest.js';
export { resolveInstall } from './resolve.js';
export {
  DEFAULT_UI_PROTOCOL_VERSION,
  indexInterfaceProviders,
  evaluateContribution,
  resolveContributions,
  listImplementations,
  selectImplementation,
  checkInterfaceUpgrade,
  checkComposition,
  checkUninstallComposition,
  type CompositionApp,
  type OwnerContributionSetting,
  type ContributionState,
  type ContributionStatus,
  type ContributionEvaluation,
  type InterfaceProviderRef,
  type InterfaceImplementation,
  type ResolveContributionsInput,
  type CheckCompositionInput,
} from './composition.js';
export {
  planInstall,
  planUpgrade,
  planUninstall,
  planCleanup,
  approvePlan,
  schemasNeedingApproval,
  type PlanInstallInput,
  type PlanResult,
} from './plan.js';
export {
  applyPlanToSnapshot,
  diffReleases,
  isRollbackCompatible,
  releaseSnapshotDigest,
} from './release.js';
export {
  ACTIVATION_TRANSITIONS,
  canTransition,
  assertTransition,
  transitionActivation,
  recoveryAction,
  isTerminalActivation,
} from './activation.js';
