/**
 * `@meitheal/compiler` — Node-side application toolchain.
 *
 * ## Responsibilities
 *
 * - **Project layout** ({@link resolveProject}): conventional app tree with explicit entries.
 * - **Trusted extraction** ({@link approveTrust}, {@link extractManifest}): execute `app.ts`
 *   only with branded approval, in a child process with a clean env (optional Node `--permission`).
 * - **Safe archives** ({@link inspectArchive}, {@link extractArchiveSafely}): never execute
 *   untrusted package contents.
 * - **Compile** ({@link compileApp}): esbuild Worker-compatible bundles, strict tsc, portability
 *   checks (not security guarantees).
 * - **Artifacts** ({@link buildArtifact}, {@link verifyArtifact}): immutable content-addressed
 *   build outputs with provenance.
 * - **Typegen driver** ({@link generateProjectTypes}, {@link checkProjectGenerated}): writes
 *   under `generated/platform/`.
 *
 * This package is **not portable** — it may use Node built-ins. Applications must not import it.
 */

export {
  CONVENTIONAL_DIRS,
  resolveProject,
  computeSourceDigest,
  type ConventionalDir,
  type ProjectLayout,
} from './project.js';

export {
  discoverFileRoutes,
  pathSegmentsToRoute,
  loadAndMergeFileRoutes,
  writeFileRouteBackendEntry,
  writeGuestSpaEntry,
  type DiscoveredPageFile,
  type DiscoveredSlotFile,
  type FileRouteDiscovery,
  type LoadedPageMeta,
  type LoadedSlotMeta,
  type FileRouteMergeResult,
} from './file-routes.js';

export { parseSourceDirectives, type AuthMode, type ParsedSourceDirectives } from './directives.js';

export {
  discoverDefinitionFiles,
  loadDiscoveredDefinitions,
  type DefinitionKind,
  type DefinitionFileDiscovery,
  type DiscoveredDefFile,
  type DiscoveredFunction,
  type DiscoveredSchema,
  type DiscoveredInterface,
  type LoadedDefinitions,
} from './discover-defs.js';

export {
  discoverApiRouteFiles,
  loadApiRoutes,
  type DiscoveredApiRouteFile,
  type LoadedApiRoute,
  type ManifestHttpRoute,
} from './api-routes.js';

export { writeDiscoveredBackendEntry, type DiscoveredBackendInput } from './backend-entry.js';

export { mergeDiscoveredIntoManifest, type MergeDiscoveredResult } from './merge-discovered.js';

export { assertSafeRelativePath, resolveInsideRoot, isWindowsReservedName } from './paths.js';

export {
  approveTrust,
  isTrustApproval,
  type TrustApproval,
  type ApproveTrustInput,
} from './trust.js';

export {
  extractManifest,
  getNodePermissionInfo,
  type ExtractManifestOptions,
  type ExtractManifestResult,
  type NodePermissionInfo,
} from './extract.js';

export {
  inspectArchive,
  extractArchiveSafely,
  buildUstarTar,
  type ArchiveEntryKind,
  type SafeArchiveEntry,
  type ArchiveInspection,
  type ExtractArchiveResult,
} from './archive.js';

export {
  compileApp,
  type CompileOptions,
  type CompileBundle,
  type CompileResult,
} from './compile.js';

export {
  buildArtifact,
  verifyArtifact,
  type ArtifactFileRole,
  type ArtifactFileEntry,
  type ArtifactProvenance,
  type ArtifactJson,
  type ArtifactDescriptor,
  type BuildArtifactOptions,
  type VerifyArtifactResult,
} from './artifact.js';

export {
  generateProjectTypes,
  checkProjectGenerated,
  computeLockAwareInputsDigest,
  type GenerateProjectTypesOptions,
  type GenerateProjectTypesResult,
  type CheckProjectGeneratedResult,
} from './typegen.js';

export {
  CompilerError,
  diagnostic,
  type CompilerDiagnostic,
  type DiagnosticSeverity,
} from './errors.js';

export {
  ARTIFACT_VERSION,
  GENERATED_RELATIVE_DIR,
  PORTABILITY_RULES,
  PRIVILEGED_PACKAGE_PATTERNS,
  NODE_PERMISSION_SUPPORTED,
  getCompilerVersion,
} from './constants.js';
