import { AppId, isValidVersion } from '@meitheal/contracts';
import type { SchemaDefinition, SchemaIR } from '@meitheal/schema';
import {
  assertKnownCapabilityId,
  type CapabilityRequirement,
  type KnownCapabilityId,
} from './capabilities.js';
import { parseConfigurationKeys, type ConfigurationKey } from './configuration.js';
import {
  parseDependencies,
  type ManifestDependencies,
  type ManifestDependenciesInput,
} from './dependencies.js';
import type { EventDefinition } from './define-event.js';
import type { FunctionDefinition } from './define-function.js';
import type { ExtensionDefinition } from './define-extension.js';
import type { InterfaceDefinition } from './define-interface.js';
import type { WorkflowRefDefinition } from './define-workflow-ref.js';
import { ManifestAuthoringError } from './errors.js';
import { freezeDeep } from './freeze.js';
import { parseManifestGrants, type ManifestGrantRequest } from './grants.js';
import {
  ENTRY_FILE_PATTERN,
  MAX_CAPABILITY_REQUIREMENTS,
  MAX_EVENTS,
  MAX_EXTENSIONS,
  MAX_FUNCTIONS,
  MAX_INTERFACES,
  MAX_MIGRATION_FILES,
  MAX_NAME_LENGTH,
  MAX_PATH_LENGTH,
  MAX_SCHEMAS,
  MAX_WORKFLOWS,
  RESERVED_PREFIX,
} from './limits.js';
import { isValidBoundedRange } from './semver-range.js';
import { parseManifestViews, type ManifestViewDeclare } from './views.js';

export interface EntryPoints {
  /** Backend bundle/entry file (explicit path — no directory scanning). */
  readonly backend: string;
  /** Optional UI entry file. */
  readonly ui?: string;
  /** Explicit migration file names (listed, never scanned). */
  readonly migrations: readonly string[];
}

export interface AppProvenance {
  readonly sourceDigest?: string;
}

export type SchemaInput = SchemaDefinition | SchemaIR;

export interface AppDefinitionInput {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  /** Bounded SDK semver range (exact / ^ / ~ / comparators; no `||`). */
  readonly sdk: string;
  readonly requires?: readonly CapabilityRequirement[];
  readonly schemas?: readonly SchemaInput[];
  readonly functions?: readonly FunctionDefinition[];
  readonly events?: readonly EventDefinition[];
  readonly interfaces?: readonly InterfaceDefinition[];
  /** Contributions this app makes to other apps' interfaces (Phase 11). */
  readonly extensions?: readonly ExtensionDefinition[];
  readonly workflows?: readonly WorkflowRefDefinition[];
  readonly dependencies?: ManifestDependenciesInput;
  readonly grants?: readonly ManifestGrantRequest[];
  readonly configuration?: readonly ConfigurationKey[];
  /**
   * Mountable remote-UI views (Phase 10). Additive; omitted when the app has no shell pages.
   * Each `id` is authorized via policy resource `interface/<id>` (read).
   */
  readonly views?: readonly ManifestViewDeclare[];
  readonly entryPoints: {
    readonly backend: string;
    readonly ui?: string;
    readonly migrations?: readonly string[];
  };
  readonly provenance?: AppProvenance;
}

/**
 * Authoring-time app definition: serializable declaration plus live handler references.
 * Call {@link buildManifest} to produce the JSON-serializable manifest.
 */
export interface AppDefinition {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly sdk: string;
  readonly requires: readonly CapabilityRequirement[];
  readonly schemas: readonly SchemaInput[];
  readonly functions: readonly FunctionDefinition[];
  readonly events: readonly EventDefinition[];
  readonly interfaces: readonly InterfaceDefinition[];
  readonly extensions: readonly ExtensionDefinition[];
  readonly workflows: readonly WorkflowRefDefinition[];
  readonly dependencies: ManifestDependencies;
  readonly grants: readonly ManifestGrantRequest[];
  readonly configuration: readonly ConfigurationKey[];
  readonly views: readonly ManifestViewDeclare[];
  readonly entryPoints: EntryPoints;
  readonly provenance?: AppProvenance;
  readonly __brand: 'AppDefinition';
}

function parseAppRequires(
  input: readonly CapabilityRequirement[] | undefined,
  path: string,
): readonly CapabilityRequirement[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    throw new ManifestAuthoringError('requires must be an array', path);
  }
  if (input.length > MAX_CAPABILITY_REQUIREMENTS) {
    throw new ManifestAuthoringError(
      `requires exceed limit of ${MAX_CAPABILITY_REQUIREMENTS}`,
      path,
    );
  }
  const out: CapabilityRequirement[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (item === null || typeof item !== 'object') {
      throw new ManifestAuthoringError('capability requirement must be an object', `${path}[${i}]`);
    }
    let id: KnownCapabilityId;
    try {
      id = assertKnownCapabilityId(item.id, `${path}[${i}].id`);
    } catch (err) {
      throw new ManifestAuthoringError(
        err instanceof Error ? err.message : String(err),
        `${path}[${i}].id`,
      );
    }
    if (seen.has(id)) {
      throw new ManifestAuthoringError(`duplicate capability "${id}"`, `${path}[${i}].id`);
    }
    seen.add(id);
    const optional = item.optional === true;
    if (item.minProtocol !== undefined) {
      if (typeof item.minProtocol !== 'string' || !isValidVersion(item.minProtocol)) {
        throw new ManifestAuthoringError(
          'minProtocol must be a strict semver',
          `${path}[${i}].minProtocol`,
        );
      }
      out.push(
        optional
          ? { id, minProtocol: item.minProtocol, optional }
          : { id, minProtocol: item.minProtocol },
      );
    } else {
      out.push(optional ? { id, optional } : { id });
    }
  }
  return out;
}

function assertEntryFile(value: string, path: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH) {
    throw new ManifestAuthoringError('invalid entry file path', path);
  }
  if (value.includes('..') || value.startsWith('/') || value.includes('\\')) {
    throw new ManifestAuthoringError(
      'entry path must be relative without .. or absolute roots',
      path,
    );
  }
  if (!ENTRY_FILE_PATTERN.test(value)) {
    throw new ManifestAuthoringError('entry path has invalid characters', path);
  }
  return value;
}

function parseEntryPoints(input: AppDefinitionInput['entryPoints'], path: string): EntryPoints {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ManifestAuthoringError('entryPoints must be an object', path);
  }
  const backend = assertEntryFile(input.backend, `${path}.backend`);
  const migrations: string[] = [];
  if (input.migrations !== undefined) {
    if (!Array.isArray(input.migrations)) {
      throw new ManifestAuthoringError('migrations must be an array', `${path}.migrations`);
    }
    if (input.migrations.length > MAX_MIGRATION_FILES) {
      throw new ManifestAuthoringError(
        `migrations exceed limit of ${MAX_MIGRATION_FILES}`,
        `${path}.migrations`,
      );
    }
    const seen = new Set<string>();
    for (let i = 0; i < input.migrations.length; i++) {
      const file = assertEntryFile(input.migrations[i]!, `${path}.migrations[${i}]`);
      if (seen.has(file)) {
        throw new ManifestAuthoringError(
          `duplicate migration "${file}"`,
          `${path}.migrations[${i}]`,
        );
      }
      seen.add(file);
      migrations.push(file);
    }
  }
  if (input.ui !== undefined) {
    return {
      backend,
      ui: assertEntryFile(input.ui, `${path}.ui`),
      migrations,
    };
  }
  return { backend, migrations };
}

function assertBrandedList<T extends { readonly __brand: string; readonly id: string }>(
  input: readonly T[] | undefined,
  brand: string,
  path: string,
  max: number,
): readonly T[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    throw new ManifestAuthoringError(`${path} must be an array`, path);
  }
  if (input.length > max) {
    throw new ManifestAuthoringError(`${path} exceeds limit of ${max}`, path);
  }
  const seen = new Set<string>();
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (item === null || typeof item !== 'object' || item.__brand !== brand) {
      throw new ManifestAuthoringError(
        `${path}[${i}] must be created with the matching define* helper`,
        `${path}[${i}]`,
      );
    }
    if (seen.has(item.id)) {
      throw new ManifestAuthoringError(`duplicate id "${item.id}"`, `${path}[${i}].id`);
    }
    seen.add(item.id);
  }
  return input;
}

function assertSchemas(
  input: readonly SchemaInput[] | undefined,
  path: string,
): readonly SchemaInput[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    throw new ManifestAuthoringError('schemas must be an array', path);
  }
  if (input.length > MAX_SCHEMAS) {
    throw new ManifestAuthoringError(`schemas exceed limit of ${MAX_SCHEMAS}`, path);
  }
  const seen = new Set<string>();
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (item === null || typeof item !== 'object') {
      throw new ManifestAuthoringError('schema entry must be an object', `${path}[${i}]`);
    }
    if (typeof item.id !== 'string' || typeof item.version !== 'string') {
      throw new ManifestAuthoringError('schema must have id and version', `${path}[${i}]`);
    }
    if (seen.has(item.id)) {
      throw new ManifestAuthoringError(`duplicate schema id "${item.id}"`, `${path}[${i}].id`);
    }
    seen.add(item.id);
  }
  return input;
}

/**
 * Declare an application. Pure and side-effect free at import time.
 * App ids use the contracts {@link AppId} slug grammar (e.g. `customer-notes`).
 */
export function defineApp(input: AppDefinitionInput): AppDefinition {
  if (input === null || typeof input !== 'object') {
    throw new ManifestAuthoringError('defineApp input must be an object', 'app');
  }

  const idResult = AppId.safeParse(input.id);
  if (!idResult.success) {
    throw new ManifestAuthoringError(
      `app id must be a lowercase dotted slug (got "${String(input.id)}")`,
      'app.id',
    );
  }
  if (idResult.data.toLowerCase().startsWith(RESERVED_PREFIX)) {
    throw new ManifestAuthoringError(`app id uses reserved prefix "${RESERVED_PREFIX}"`, 'app.id');
  }

  if (
    typeof input.name !== 'string' ||
    input.name.length === 0 ||
    input.name.length > MAX_NAME_LENGTH
  ) {
    throw new ManifestAuthoringError('app name must be a non-empty string ≤ 128', 'app.name');
  }

  if (typeof input.version !== 'string' || !isValidVersion(input.version)) {
    throw new ManifestAuthoringError(
      `app version must be a valid semver (got "${String(input.version)}")`,
      'app.version',
    );
  }

  if (typeof input.sdk !== 'string' || !isValidBoundedRange(input.sdk)) {
    throw new ManifestAuthoringError(
      `sdk must be a bounded semver range (got "${String(input.sdk)}")`,
      'app.sdk',
    );
  }

  const requires = parseAppRequires(input.requires, 'app.requires');
  const schemas = assertSchemas(input.schemas, 'app.schemas');
  const functions = assertBrandedList(
    input.functions,
    'FunctionDefinition',
    'app.functions',
    MAX_FUNCTIONS,
  );
  const events = assertBrandedList(input.events, 'EventDefinition', 'app.events', MAX_EVENTS);
  const interfaces = assertBrandedList(
    input.interfaces,
    'InterfaceDefinition',
    'app.interfaces',
    MAX_INTERFACES,
  );
  const extensions = assertBrandedList(
    input.extensions,
    'ExtensionDefinition',
    'app.extensions',
    MAX_EXTENSIONS,
  );
  const workflows = assertBrandedList(
    input.workflows,
    'WorkflowRefDefinition',
    'app.workflows',
    MAX_WORKFLOWS,
  );

  const dependencies = parseDependencies(input.dependencies, 'app.dependencies');
  const grants = parseManifestGrants(input.grants ?? [], 'app.grants');
  const configuration = parseConfigurationKeys(input.configuration ?? [], 'app.configuration');
  const views = parseManifestViews(input.views, 'app.views');
  const entryPoints = parseEntryPoints(input.entryPoints, 'app.entryPoints');

  let provenance: AppProvenance | undefined;
  if (input.provenance !== undefined) {
    if (input.provenance === null || typeof input.provenance !== 'object') {
      throw new ManifestAuthoringError('provenance must be an object', 'app.provenance');
    }
    if (input.provenance.sourceDigest !== undefined) {
      if (
        typeof input.provenance.sourceDigest !== 'string' ||
        !/^sha256:[0-9a-f]{64}$/.test(input.provenance.sourceDigest)
      ) {
        throw new ManifestAuthoringError(
          'sourceDigest must be sha256:<hex>',
          'app.provenance.sourceDigest',
        );
      }
      provenance = { sourceDigest: input.provenance.sourceDigest };
    } else {
      provenance = {};
    }
  }

  const def: AppDefinition = {
    id: idResult.data,
    name: input.name,
    version: input.version,
    sdk: input.sdk,
    requires,
    schemas,
    functions,
    events,
    interfaces,
    extensions,
    workflows,
    dependencies,
    grants,
    configuration,
    views,
    entryPoints,
    __brand: 'AppDefinition',
  };
  if (provenance !== undefined) {
    (def as { provenance?: AppProvenance }).provenance = provenance;
  }
  return freezeDeep(def) as AppDefinition;
}
