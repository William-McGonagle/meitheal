import type { JsonValue } from '@meitheal/contracts';
import type { TriggerIR } from '@meitheal/workflows';
import type { CapabilityRequirement } from './capabilities.js';
import type { ConfigurationKey } from './configuration.js';
import type { ManifestDependencies } from './dependencies.js';
import type { EntryPoints } from './define-app.js';
import type { ManifestExtension } from './define-extension.js';
import type { InterfaceFunctionRef, InterfaceKind } from './define-interface.js';
import type { ManifestInterfaceAdapter } from './interface-adapters.js';
import type { ManifestJsonSchema } from './json-schema.js';
import type { AuthMode } from './auth-mode.js';
import type { ManifestSlot } from './slots.js';
import type { ManifestDiagnostic } from './errors.js';
import type { ManifestGrantRequest } from './grants.js';
import type { ManifestViewDeclare, ManifestViewUiMode } from './views.js';

export type { ManifestViewDeclare, ManifestViewUiMode };

export interface ManifestFunctionProvide {
  readonly id: string;
  readonly version: string;
  readonly inputSchema: { readonly [key: string]: JsonValue };
  readonly inputDigest: string;
  readonly outputSchema: { readonly [key: string]: JsonValue };
  readonly outputDigest: string;
  readonly errors: readonly string[];
  readonly grants: readonly ManifestGrantRequest[];
  readonly requires: readonly CapabilityRequirement[];
  /** Omitted ≡ `session`. */
  readonly authMode?: AuthMode;
}

export interface ManifestEventProvide {
  readonly id: string;
  readonly version: string;
  readonly payloadSchema: { readonly [key: string]: JsonValue };
  readonly payloadDigest: string;
}

export interface ManifestInterfaceProvide {
  readonly id: string;
  readonly version: string;
  readonly kind: InterfaceKind;
  readonly functions: readonly InterfaceFunctionRef[];
  readonly surfaceSlots: readonly string[];
  /** Typed slot contracts; absent for legacy string-only interfaces. */
  readonly slots?: readonly ManifestSlot[];
  readonly contextSchema?: ManifestJsonSchema;
  readonly contextDigest?: string;
  readonly route?: string;
  readonly adapters?: readonly ManifestInterfaceAdapter[];
}

export interface ManifestSchemaProvide {
  readonly id: string;
  readonly version: string;
  readonly digest: string;
}

export interface ManifestWorkflowProvide {
  readonly id: string;
  readonly version: string;
  readonly triggers: readonly TriggerIR[];
}

export interface ManifestProvides {
  readonly functions: readonly ManifestFunctionProvide[];
  readonly events: readonly ManifestEventProvide[];
  readonly interfaces: readonly ManifestInterfaceProvide[];
  readonly schemas: readonly ManifestSchemaProvide[];
  readonly workflows: readonly ManifestWorkflowProvide[];
  /** Contributions to other apps' interfaces. Omitted when the app has none. */
  readonly extensions?: readonly ManifestExtension[];
}

/**
 * File-discovered HTTP API route (`api/**\/route.ts`, ADR-0013).
 * `path` is relative to the app mount (`/api/apps/<appId>` on the local runner).
 */
export interface ManifestHttpRoute {
  readonly id: string;
  readonly version: string;
  /** Public path under the app mount, e.g. `/v1/customers` (`[id]` segments become `:id`). */
  readonly path: string;
  readonly methods: readonly string[];
  readonly authMode: AuthMode;
  /** Project-relative source file (informational; not an entry point). */
  readonly relPath: string;
}

export interface ManifestProvenance {
  readonly sourceDigest?: string;
}

/**
 * JSON-serializable, versioned app manifest (`manifestVersion: 1`).
 * Handlers are never present. Digests are content-addressed over canonical JSON.
 */
export interface AppManifest {
  readonly manifestVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly sdk: string;
  readonly requires: readonly CapabilityRequirement[];
  readonly provides: ManifestProvides;
  readonly dependencies: ManifestDependencies;
  readonly grants: readonly ManifestGrantRequest[];
  readonly configuration: readonly ConfigurationKey[];
  /** Mountable remote-UI views (Phase 10). Omitted or empty when none. */
  readonly views?: readonly ManifestViewDeclare[];
  /** File-discovered HTTP API routes (ADR-0013). Omitted when none. */
  readonly httpRoutes?: readonly ManifestHttpRoute[];
  readonly entryPoints: EntryPoints;
  readonly provenance?: ManifestProvenance;
}

export interface BuildManifestResult {
  readonly manifest: AppManifest;
  readonly diagnostics: readonly ManifestDiagnostic[];
}
