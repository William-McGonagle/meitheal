import {
  canonicalizeSchema,
  schemaDigest,
  type SchemaDefinition,
  type SchemaIR,
} from '@meitheal/schema';
import type { AppDefinition, SchemaInput } from './define-app.js';
import type { EventDefinition } from './define-event.js';
import type { FunctionDefinition } from './define-function.js';
import type { InterfaceDefinition } from './define-interface.js';
import type { WorkflowRefDefinition } from './define-workflow-ref.js';
import type { ManifestExtension } from './define-extension.js';
import { diagnostic, type ManifestDiagnostic } from './errors.js';
import { freezeDeep } from './freeze.js';
import { deriveRequestedGrants, grantsCover } from './grants.js';
import { jsonSchemaDigest, zodToJsonSchema } from './json-schema.js';
import { MANIFEST_VERSION } from './limits.js';
import type {
  AppManifest,
  BuildManifestResult,
  ManifestEventProvide,
  ManifestFunctionProvide,
  ManifestInterfaceProvide,
  ManifestProvides,
  ManifestSchemaProvide,
  ManifestWorkflowProvide,
} from './manifest-types.js';
import { satisfies } from './semver-range.js';

function isSchemaIR(value: SchemaInput): value is SchemaIR {
  return (
    Array.isArray((value as SchemaIR).tables) &&
    !('__brand' in value && (value as SchemaDefinition).__brand === 'SchemaDefinition')
  );
}

async function toSchemaProvide(
  schema: SchemaInput,
  path: string,
  diagnostics: ManifestDiagnostic[],
): Promise<ManifestSchemaProvide | undefined> {
  try {
    const ir = isSchemaIR(schema) ? schema : canonicalizeSchema(schema as SchemaDefinition);
    if (ir.id !== schema.id || ir.version !== schema.version) {
      diagnostics.push(
        diagnostic(
          'SCHEMA_ID_MISMATCH',
          path,
          `schema id/version mismatch between authoring and IR`,
        ),
      );
      return undefined;
    }
    const digest = await schemaDigest(ir);
    return { id: ir.id, version: ir.version, digest };
  } catch (err) {
    diagnostics.push(
      diagnostic(
        'SCHEMA_CANONICALIZE_FAILED',
        path,
        err instanceof Error ? err.message : String(err),
      ),
    );
    return undefined;
  }
}

async function toFunctionProvide(
  fn: AppDefinition['functions'][number],
  path: string,
  diagnostics: ManifestDiagnostic[],
): Promise<ManifestFunctionProvide | undefined> {
  try {
    const inputSchema = zodToJsonSchema(fn.input, `${path}.input`);
    const outputSchema = zodToJsonSchema(fn.output, `${path}.output`);
    const inputDigest = await jsonSchemaDigest(inputSchema);
    const outputDigest = await jsonSchemaDigest(outputSchema);
    return {
      id: fn.id,
      version: fn.version,
      inputSchema,
      inputDigest,
      outputSchema,
      outputDigest,
      errors: fn.errors,
      grants: fn.access.grants,
      requires: fn.requires,
      // Absent ≡ `session`; only non-default modes are persisted (keeps digests stable).
      ...(fn.auth !== undefined && fn.auth !== 'session' ? { authMode: fn.auth } : {}),
    };
  } catch (err) {
    diagnostics.push(
      diagnostic('FUNCTION_SCHEMA_FAILED', path, err instanceof Error ? err.message : String(err)),
    );
    return undefined;
  }
}

async function toInterfaceProvide(iface: InterfaceDefinition): Promise<ManifestInterfaceProvide> {
  const provide: Mutable<ManifestInterfaceProvide> = {
    id: iface.id,
    version: iface.version,
    kind: iface.kind,
    functions: iface.functions,
    surfaceSlots: iface.surfaceSlots,
  };
  if (iface.slots !== undefined) provide.slots = iface.slots;
  if (iface.contextSchema !== undefined) {
    provide.contextSchema = iface.contextSchema;
    provide.contextDigest = await jsonSchemaDigest(iface.contextSchema);
  }
  if (iface.route !== undefined) provide.route = iface.route;
  if (iface.adapters !== undefined) provide.adapters = iface.adapters;
  return provide;
}

export interface DiscoveredDefinitions {
  readonly schemas?: readonly SchemaInput[];
  readonly functions?: readonly FunctionDefinition[];
  readonly interfaces?: readonly InterfaceDefinition[];
  readonly events?: readonly EventDefinition[];
  readonly workflows?: readonly WorkflowRefDefinition[];
}

export interface DiscoveredProvides {
  readonly schemas: readonly ManifestSchemaProvide[];
  readonly functions: readonly ManifestFunctionProvide[];
  readonly interfaces: readonly ManifestInterfaceProvide[];
  readonly events: readonly ManifestEventProvide[];
  readonly workflows: readonly ManifestWorkflowProvide[];
  readonly diagnostics: readonly ManifestDiagnostic[];
}

/**
 * Convert standalone definitions (file-discovered `schemas/`, `functions/`, `interfaces/`,
 * `events/`, `workflows/`) to manifest provide shapes using the same path as {@link buildManifest}.
 * Sorted by id.
 */
export async function buildProvidesFromDefinitions(
  defs: DiscoveredDefinitions,
): Promise<DiscoveredProvides> {
  const diagnostics: ManifestDiagnostic[] = [];
  const schemas: ManifestSchemaProvide[] = [];
  const functions: ManifestFunctionProvide[] = [];
  const interfaces: ManifestInterfaceProvide[] = [];
  const events: ManifestEventProvide[] = [];
  const workflows: ManifestWorkflowProvide[] = [];
  const schemaDefs = defs.schemas ?? [];
  for (let i = 0; i < schemaDefs.length; i++) {
    const p = await toSchemaProvide(schemaDefs[i]!, `discovered.schemas[${i}]`, diagnostics);
    if (p) schemas.push(p);
  }
  const fnDefs = defs.functions ?? [];
  for (let i = 0; i < fnDefs.length; i++) {
    const p = await toFunctionProvide(fnDefs[i]!, `discovered.functions[${i}]`, diagnostics);
    if (p) functions.push(p);
  }
  for (const iface of defs.interfaces ?? []) interfaces.push(await toInterfaceProvide(iface));
  const eventDefs = defs.events ?? [];
  for (let i = 0; i < eventDefs.length; i++) {
    const p = await toEventProvide(eventDefs[i]!, `discovered.events[${i}]`, diagnostics);
    if (p) events.push(p);
  }
  for (const wf of defs.workflows ?? []) {
    workflows.push({ id: wf.id, version: wf.version, triggers: wf.triggers });
  }
  return {
    schemas: sortById(schemas),
    functions: sortById(functions),
    interfaces: sortById(interfaces),
    events: sortById(events),
    workflows: sortById(workflows),
    diagnostics,
  };
}

async function toEventProvide(
  event: AppDefinition['events'][number],
  path: string,
  diagnostics: ManifestDiagnostic[],
): Promise<ManifestEventProvide | undefined> {
  try {
    const payloadSchema = zodToJsonSchema(event.payload, `${path}.payload`);
    const payloadDigest = await jsonSchemaDigest(payloadSchema);
    return {
      id: event.id,
      version: event.version,
      payloadSchema,
      payloadDigest,
    };
  } catch (err) {
    diagnostics.push(
      diagnostic('EVENT_SCHEMA_FAILED', path, err instanceof Error ? err.message : String(err)),
    );
    return undefined;
  }
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function sortById<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function crossCheck(
  app: AppDefinition,
  grants: AppManifest['grants'],
  provides: ManifestProvides,
  diagnostics: ManifestDiagnostic[],
): void {
  const appCapIds = new Set(app.requires.map((r) => r.id));
  const providedFnIds = new Set(provides.functions.map((f) => f.id));
  const providedEventIds = new Set(provides.events.map((e) => e.id));
  const depFnIds = new Set(app.dependencies.functions.map((d) => d.id));
  const depEventIds = new Set(app.dependencies.events.map((d) => d.id));

  for (const fn of provides.functions) {
    for (const req of fn.requires) {
      if (!appCapIds.has(req.id)) {
        diagnostics.push(
          diagnostic(
            'FUNCTION_CAPABILITY_UNDECLARED',
            `provides.functions.${fn.id}.requires`,
            `function requires capability "${req.id}" not declared at app level`,
          ),
        );
      }
    }
    if (!grantsCover(grants, fn.grants)) {
      diagnostics.push(
        diagnostic(
          'FUNCTION_GRANT_UNCOVERED',
          `provides.functions.${fn.id}.grants`,
          `function grants are not covered by app-level grants`,
        ),
      );
    }
  }

  for (const iface of provides.interfaces) {
    for (const ref of iface.functions) {
      const local = provides.functions.find((f) => f.id === ref.id);
      if (local) {
        if (!satisfies(local.version, ref.versionRange)) {
          diagnostics.push(
            diagnostic(
              'INTERFACE_FUNCTION_VERSION',
              `provides.interfaces.${iface.id}.functions`,
              `local function "${ref.id}@${local.version}" does not satisfy "${ref.versionRange}"`,
            ),
          );
        }
        continue;
      }
      if (!depFnIds.has(ref.id) && !providedFnIds.has(ref.id)) {
        diagnostics.push(
          diagnostic(
            'INTERFACE_FUNCTION_MISSING',
            `provides.interfaces.${iface.id}.functions`,
            `interface references function "${ref.id}" which is neither provided nor a declared dependency`,
          ),
        );
      }
    }
  }

  const depIfaceIds = new Set(app.dependencies.interfaces.map((d) => d.id));
  const providedIfaceIds = new Set(provides.interfaces.map((i) => i.id));
  const viewIds = new Set(app.views.map((v) => v.id));
  for (const ext of provides.extensions ?? []) {
    if (!depIfaceIds.has(ext.interface.id) && !providedIfaceIds.has(ext.interface.id)) {
      diagnostics.push(
        diagnostic(
          'EXTENSION_INTERFACE_UNDECLARED',
          `provides.extensions.${ext.id}.interface`,
          `extension targets interface "${ext.interface.id}" which is neither provided nor a declared dependency`,
        ),
      );
    }
    for (const c of ext.contributions) {
      if (!viewIds.has(c.view)) {
        diagnostics.push(
          diagnostic(
            'EXTENSION_VIEW_MISSING',
            `provides.extensions.${ext.id}.contributions.${c.id}.view`,
            `contribution view "${c.view}" is not declared in app views`,
          ),
        );
      }
    }
  }
  for (const view of app.views) {
    const target = view.implements?.interface;
    if (target !== undefined && !depIfaceIds.has(target) && !providedIfaceIds.has(target)) {
      diagnostics.push(
        diagnostic(
          'VIEW_INTERFACE_UNDECLARED',
          `views.${view.id}.implements`,
          `view implements interface "${target}" which is neither provided nor a declared dependency`,
        ),
      );
    }
  }

  for (const wf of provides.workflows) {
    for (let i = 0; i < wf.triggers.length; i++) {
      const t = wf.triggers[i]!;
      if (t.kind !== 'event') continue;
      if (providedEventIds.has(t.eventContractId) || depEventIds.has(t.eventContractId)) {
        const local = provides.events.find((e) => e.id === t.eventContractId);
        if (local && !satisfies(local.version, t.versionRange)) {
          diagnostics.push(
            diagnostic(
              'WORKFLOW_EVENT_VERSION',
              `provides.workflows.${wf.id}.triggers[${i}]`,
              `local event "${t.eventContractId}@${local.version}" does not satisfy "${t.versionRange}"`,
            ),
          );
        }
        continue;
      }
      diagnostics.push(
        diagnostic(
          'WORKFLOW_EVENT_MISSING',
          `provides.workflows.${wf.id}.triggers[${i}]`,
          `workflow trigger references event "${t.eventContractId}" which is neither provided nor a declared dependency`,
        ),
      );
    }
  }

  // Schema aliases (ids) uniqueness already enforced; warn on empty provides when nothing declared.
  void providedFnIds;
}

/**
 * Build a deterministic, JSON-serializable {@link AppManifest} from an {@link AppDefinition}.
 * Handlers are stripped. Digests are content-addressed. Diagnostics collect all issues.
 */
export async function buildManifest(app: AppDefinition): Promise<BuildManifestResult> {
  if (app === null || typeof app !== 'object' || app.__brand !== 'AppDefinition') {
    return {
      manifest: freezeDeep({
        manifestVersion: MANIFEST_VERSION,
        id: 'invalid',
        name: 'invalid',
        version: '0.0.0',
        sdk: '0.0.0',
        requires: [],
        provides: { functions: [], events: [], interfaces: [], schemas: [], workflows: [] },
        dependencies: { apps: [], schemas: [], functions: [], events: [], interfaces: [] },
        grants: [],
        configuration: [],
        entryPoints: { backend: 'index.js', migrations: [] },
      }) as AppManifest,
      diagnostics: [
        diagnostic('INVALID_APP_DEFINITION', 'app', 'buildManifest requires a defineApp() result'),
      ],
    };
  }

  const diagnostics: ManifestDiagnostic[] = [];

  const schemaProvides: ManifestSchemaProvide[] = [];
  for (let i = 0; i < app.schemas.length; i++) {
    const p = await toSchemaProvide(app.schemas[i]!, `app.schemas[${i}]`, diagnostics);
    if (p) schemaProvides.push(p);
  }

  const functionProvides: ManifestFunctionProvide[] = [];
  for (let i = 0; i < app.functions.length; i++) {
    const p = await toFunctionProvide(app.functions[i]!, `app.functions[${i}]`, diagnostics);
    if (p) functionProvides.push(p);
  }

  const eventProvides: ManifestEventProvide[] = [];
  for (let i = 0; i < app.events.length; i++) {
    const p = await toEventProvide(app.events[i]!, `app.events[${i}]`, diagnostics);
    if (p) eventProvides.push(p);
  }

  const interfaceProvides: ManifestInterfaceProvide[] = [];
  for (const iface of app.interfaces) {
    interfaceProvides.push(await toInterfaceProvide(iface));
  }

  const workflowProvides: ManifestWorkflowProvide[] = app.workflows.map((wf) => ({
    id: wf.id,
    version: wf.version,
    triggers: wf.triggers,
  }));

  const extensionProvides: ManifestExtension[] = app.extensions.map((ext) => ({
    id: ext.id,
    interface: ext.interface,
    contributions: ext.contributions,
  }));

  const provides: ManifestProvides = {
    functions: sortById(functionProvides),
    events: sortById(eventProvides),
    interfaces: sortById(interfaceProvides),
    schemas: sortById(schemaProvides),
    workflows: sortById(workflowProvides),
    ...(extensionProvides.length > 0 ? { extensions: sortById(extensionProvides) } : {}),
  };

  // Authors no longer repeat function access / invoke / view grants at app level (ADR-0013):
  // requested grants = explicit app grants ∪ function access ∪ function invoke ∪ view read.
  const grants = deriveRequestedGrants({
    functionGrants: provides.functions.flatMap((f) => f.grants),
    functionIds: provides.functions.map((f) => f.id),
    viewIds: app.views.map((v) => v.id),
    existing: app.grants,
  });

  crossCheck(app, grants, provides, diagnostics);

  const manifest: AppManifest = {
    manifestVersion: MANIFEST_VERSION,
    id: app.id,
    name: app.name,
    version: app.version,
    sdk: app.sdk,
    requires: [...app.requires].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    provides,
    dependencies: {
      apps: sortById(app.dependencies.apps),
      schemas: sortById(app.dependencies.schemas),
      functions: sortById(app.dependencies.functions),
      events: sortById(app.dependencies.events),
      interfaces: sortById(app.dependencies.interfaces),
    },
    grants,
    configuration: app.configuration,
    entryPoints: app.entryPoints,
  };

  if (app.views.length > 0) {
    (manifest as { views?: AppManifest['views'] }).views = [...app.views];
  }

  if (app.provenance !== undefined) {
    (manifest as { provenance?: AppManifest['provenance'] }).provenance = { ...app.provenance };
  }

  // Ensure no handler leakage: structured clone via JSON after canonicalize path.
  const leaked = JSON.stringify(manifest).includes('"handler"');
  if (leaked) {
    diagnostics.push(
      diagnostic('HANDLER_LEAK', 'manifest', 'serialized manifest must not contain handlers'),
    );
  }

  return {
    manifest: freezeDeep(manifest) as AppManifest,
    diagnostics: freezeDeep(diagnostics) as readonly ManifestDiagnostic[],
  };
}
