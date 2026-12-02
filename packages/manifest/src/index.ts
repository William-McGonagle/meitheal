/**
 * `@meitheal/manifest` — portable app declarations, validated manifests, and pure type generation.
 *
 * ## Authoring
 *
 * ```ts
 * import { z } from 'zod';
 * import {
 *   defineApp, defineFunction, defineEvent, defineInterface, defineWorkflowRef,
 *   buildManifest, validateManifest, generateTypes, satisfies,
 * } from '@meitheal/manifest';
 *
 * const createNote = defineFunction({
 *   id: 'notes.create',
 *   version: '1.0.0',
 *   input: z.object({ content: z.string() }),
 *   output: z.object({ id: z.string() }),
 *   access: { grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create'] }] },
 *   requires: [{ id: 'db' }],
 *   handler: async (_ctx, input) => ({ id: 'n1' }),
 * });
 *
 * const app = defineApp({
 *   id: 'customer-notes',
 *   name: 'Customer Notes',
 *   version: '1.0.0',
 *   sdk: '^0.0.0',
 *   requires: [{ id: 'db' }, { id: 'auth' }],
 *   functions: [createNote],
 *   grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create'] }],
 *   entryPoints: { backend: 'src/index.ts', migrations: ['001_init.js'] },
 * });
 *
 * const { manifest, diagnostics } = await buildManifest(app);
 * ```
 *
 * ## Portability
 *
 * No Node built-ins, SQLite, or runner imports. Digests use `crypto.subtle` via `@meitheal/contracts`.
 */

export { MANIFEST_VERSION } from './limits.js';
export {
  MAX_NAME_LENGTH,
  MAX_STRING_LENGTH,
  MAX_PATH_LENGTH,
  MAX_CONFIG_KEYS,
  MAX_GRANTS,
  MAX_CAPABILITY_REQUIREMENTS,
  MAX_FUNCTIONS,
  MAX_EVENTS,
  MAX_INTERFACES,
  MAX_SCHEMAS,
  MAX_WORKFLOWS,
  MAX_VIEWS,
  MAX_APP_DEPENDENCIES,
  MAX_CONTRACT_DEPENDENCIES,
  MAX_MIGRATION_FILES,
  MAX_SURFACE_SLOTS,
  MAX_INTERFACE_FUNCTIONS,
  MAX_EXTENSIONS,
  MAX_CONTRIBUTIONS_PER_EXTENSION,
  MAX_SLOT_ACTIONS,
  MAX_SLOT_CONTRIBUTIONS,
  MAX_INTERFACE_ADAPTERS,
  MAX_ROUTE_LENGTH,
  MAX_FUNCTION_ERRORS,
  MAX_JSON_SCHEMA_DEPTH,
  MAX_JSON_SCHEMA_NODES,
  RESERVED_PREFIX,
  FORBIDDEN_KEYS,
  ENTRY_FILE_PATTERN,
  CONFIG_KEY_PATTERN,
  SURFACE_SLOT_PATTERN,
} from './limits.js';

export { freezeDeep, isDeepFrozen } from './freeze.js';
export { ManifestAuthoringError, diagnostic, type ManifestDiagnostic } from './errors.js';

export {
  KNOWN_CAPABILITY_IDS,
  isKnownCapabilityId,
  assertKnownCapabilityId,
  canonicalCapabilityId,
  type KnownCapabilityId,
  type CapabilityRequirement,
} from './capabilities.js';

export {
  parseBoundedRange,
  isValidBoundedRange,
  minVersionOfRange,
  satisfies,
  type BoundedRangeAtom,
  type ParsedBoundedRange,
} from './semver-range.js';

export { zodToJsonSchema, jsonSchemaDigest, type ManifestJsonSchema } from './json-schema.js';

export {
  parseManifestGrant,
  parseManifestGrants,
  grantsCover,
  unionGrants,
  deriveRequestedGrants,
  manifestGrantRequestSchema,
  type ManifestGrantRequest,
  type DeriveRequestedGrantsInput,
} from './grants.js';

export { AUTH_MODES, isAuthMode, type AuthMode } from './auth-mode.js';

export {
  CONFIG_VALUE_TYPES,
  parseConfigurationKeys,
  type ConfigValueType,
  type ConfigurationKey,
} from './configuration.js';

export {
  parseDependencies,
  type VersionedDependency,
  type ManifestDependencies,
  type ManifestDependenciesInput,
} from './dependencies.js';

export {
  defineFunction,
  type FunctionDefinition,
  type FunctionDefinitionInput,
  type FunctionAccess,
  type FunctionContractJson,
} from './define-function.js';

export {
  defineEvent,
  type EventDefinition,
  type EventDefinitionInput,
  type EventContractJson,
} from './define-event.js';

export {
  defineExtension,
  EXTENSION_ID_PATTERN,
  DEFAULT_CONTRIBUTION_ORDER,
  DEFAULT_CONTRIBUTION_UI_PROTOCOL,
  type ContributionInput,
  type ExtensionDefinition,
  type ExtensionDefinitionInput,
  type ManifestContribution,
  type ManifestExtension,
} from './define-extension.js';

export {
  SLOT_KINDS,
  SLOT_MULTIPLICITIES,
  SLOT_ACCEPTS,
  DEFAULT_SLOT_MAX,
  parseSlotDefinitions,
  type SlotKind,
  type SlotMultiplicity,
  type SlotActionInput,
  type SlotDefinitionInput,
  type ManifestSlot,
  type ManifestSlotAction,
} from './slots.js';

export {
  parseInterfaceAdapters,
  findInterfaceAdapter,
  adaptContext,
  adaptSlotId,
  adaptActionId,
  type InterfaceAdapterInput,
  type ManifestInterfaceAdapter,
} from './interface-adapters.js';

export {
  defineInterface,
  INTERFACE_ROUTE_PATTERN,
  INTERFACE_KINDS,
  type InterfaceKind,
  type InterfaceFunctionRef,
  type InterfaceDefinition,
  type InterfaceDefinitionInput,
  type InterfaceContractJson,
} from './define-interface.js';

export {
  defineWorkflowRef,
  type WorkflowRefInput,
  type WorkflowRefDefinition,
  type WorkflowContractJson,
} from './define-workflow-ref.js';

export {
  defineApp,
  type AppDefinition,
  type AppDefinitionInput,
  type EntryPoints,
  type AppProvenance,
  type SchemaInput,
} from './define-app.js';

export type {
  AppManifest,
  ManifestProvides,
  ManifestFunctionProvide,
  ManifestEventProvide,
  ManifestInterfaceProvide,
  ManifestSchemaProvide,
  ManifestWorkflowProvide,
  ManifestProvenance,
  ManifestViewDeclare,
  ManifestViewUiMode,
  ManifestHttpRoute,
  BuildManifestResult,
} from './manifest-types.js';

export { parseManifestViews } from './views.js';

export {
  buildManifest,
  buildProvidesFromDefinitions,
  type DiscoveredDefinitions,
  type DiscoveredProvides,
} from './build-manifest.js';

export {
  validateManifest,
  assertValidManifest,
  appManifestSchema,
  HTTP_METHODS,
  type ValidateManifestResult,
} from './validate-manifest.js';

export { canonicalManifest, manifestDigest, stripProvenanceForDigest } from './canonical.js';

export { contractRefs, type ContractRef } from './contract-refs.js';

export {
  generateTypes,
  checkGenerated,
  type GeneratedFile,
  type GenerateTypesInput,
  type GenerateTypesResult,
  type DependencyContractInput,
  type CheckGeneratedResult,
} from './generate-types.js';

export { sanitizeIdentifier, tsStringLiteral, requireSafeIdent } from './sanitize.js';
