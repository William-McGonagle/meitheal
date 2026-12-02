/**
 * Merge file-discovered schemas / functions / interfaces / events / workflows / HTTP routes
 * into the manifest the `app.ts` child produced (ADR-0013).
 *
 * - Merge by id; the file-discovered definition wins. A warning is emitted only when it
 *   differs from an explicit `app.ts` entry (re-listing the same definition is silent).
 * - App-level requested grants are re-derived: explicit ∪ function access ∪ `function/<id>:invoke`
 *   ∪ `interface/<viewId>:read`.
 */

import {
  buildProvidesFromDefinitions,
  deriveRequestedGrants,
  validateManifest,
  type AppManifest,
  type ManifestEventProvide,
  type ManifestFunctionProvide,
  type ManifestInterfaceProvide,
  type ManifestSchemaProvide,
  type ManifestWorkflowProvide,
} from '@meitheal/manifest';
import { canonicalizeSchema, type SchemaIR } from '@meitheal/schema';
import { canonicalizeWorkflow, type WorkflowIR } from '@meitheal/workflows';
import type { LoadedApiRoute } from './api-routes.js';
import type { LoadedDefinitions } from './discover-defs.js';
import { CompilerError, diagnostic, type CompilerDiagnostic } from './errors.js';

export interface MergeDiscoveredResult {
  readonly manifest: AppManifest;
  /** Base schema IRs with discovered schemas replacing same-id entries. */
  readonly schemas: readonly SchemaIR[];
  /** Base workflow IRs with discovered full workflows replacing same-id entries. */
  readonly workflows: readonly WorkflowIR[];
  readonly diagnostics: readonly CompilerDiagnostic[];
}

function byId<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function canon(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
      );
    }
    return v;
  });
}

function withoutAuth(fn: ManifestFunctionProvide): unknown {
  const { authMode: _authMode, ...rest } = fn;
  return rest;
}

function mergeById<T extends { readonly id: string }>(
  base: readonly T[],
  discovered: readonly { readonly item: T; readonly relPath: string }[],
  kind: string,
  same: (a: T, b: T) => boolean,
  diagnostics: CompilerDiagnostic[],
): T[] {
  const map = new Map<string, T>(base.map((b) => [b.id, b]));
  for (const { item, relPath } of discovered) {
    const existing = map.get(item.id);
    if (existing !== undefined && !same(existing, item)) {
      diagnostics.push(
        diagnostic(
          'warning',
          'DISCOVERED_DEF_OVERRIDE',
          `discovered ${kind} "${item.id}" overrides a different explicit app.ts entry`,
          { file: relPath },
        ),
      );
    }
    map.set(item.id, item);
  }
  return byId([...map.values()]);
}

export async function mergeDiscoveredIntoManifest(
  base: AppManifest,
  baseSchemas: readonly SchemaIR[],
  baseWorkflows: readonly WorkflowIR[],
  defs: LoadedDefinitions,
  apiRoutes: readonly LoadedApiRoute[],
): Promise<MergeDiscoveredResult> {
  const diagnostics: CompilerDiagnostic[] = [];
  const provides = await buildProvidesFromDefinitions({
    schemas: defs.schemas.map((s) => s.definition),
    functions: defs.functions.map((f) => f.definition),
    interfaces: defs.interfaces.map((i) => i.definition),
    events: defs.events.map((e) => e.definition),
    workflows: defs.workflows.map((w) => w.definition),
  });
  if (provides.diagnostics.length > 0) {
    throw new CompilerError('VALIDATION_FAILED', 'discovered definitions failed to convert', {
      diagnostics: provides.diagnostics.map((d) =>
        diagnostic('error', d.code, `${d.path}: ${d.message}`),
      ),
    });
  }

  const fileOf = (
    kind: 'schemas' | 'functions' | 'interfaces' | 'events' | 'workflows',
    id: string,
  ): string => defs[kind].find((d) => d.definition.id === id)?.file.relPath ?? kind;

  // Effective auth per discovered function (file directive ?? defineFunction auth ?? session).
  const authById = new Map(defs.functions.map((f) => [f.definition.id, f.authMode]));
  const discoveredFunctions = provides.functions.map((fn): ManifestFunctionProvide => {
    const mode = authById.get(fn.id);
    const { authMode: _drop, ...rest } = fn;
    return mode !== undefined && mode !== 'session' ? { ...rest, authMode: mode } : rest;
  });

  const functions = mergeById<ManifestFunctionProvide>(
    base.provides.functions,
    discoveredFunctions.map((item) => ({ item, relPath: fileOf('functions', item.id) })),
    'function',
    (a, b) => canon(withoutAuth(a)) === canon(withoutAuth(b)),
    diagnostics,
  );
  const schemas = mergeById<ManifestSchemaProvide>(
    base.provides.schemas,
    provides.schemas.map((item) => ({ item, relPath: fileOf('schemas', item.id) })),
    'schema',
    (a, b) => a.version === b.version && a.digest === b.digest,
    diagnostics,
  );
  const interfaces = mergeById<ManifestInterfaceProvide>(
    base.provides.interfaces,
    provides.interfaces.map((item) => ({ item, relPath: fileOf('interfaces', item.id) })),
    'interface',
    (a, b) => canon(a) === canon(b),
    diagnostics,
  );
  const events = mergeById<ManifestEventProvide>(
    base.provides.events,
    provides.events.map((item) => ({ item, relPath: fileOf('events', item.id) })),
    'event',
    (a, b) =>
      a.version === b.version &&
      a.payloadDigest === b.payloadDigest &&
      canon(a.payloadSchema) === canon(b.payloadSchema),
    diagnostics,
  );
  const workflows = mergeById<ManifestWorkflowProvide>(
    base.provides.workflows,
    provides.workflows.map((item) => ({ item, relPath: fileOf('workflows', item.id) })),
    'workflow',
    (a, b) => a.version === b.version && canon(a.triggers) === canon(b.triggers),
    diagnostics,
  );

  // Discovered functions get the same cross-checks `buildManifest` applies to explicit ones.
  const appCapIds = new Set(base.requires.map((r) => r.id));
  for (const fn of discoveredFunctions) {
    for (const req of fn.requires) {
      if (!appCapIds.has(req.id)) {
        diagnostics.push(
          diagnostic(
            'error',
            'FUNCTION_CAPABILITY_UNDECLARED',
            `function "${fn.id}" requires capability "${req.id}" not declared at app level`,
            { file: fileOf('functions', fn.id) },
          ),
        );
      }
    }
  }
  const fnIds = new Set(functions.map((f) => f.id));
  const depFnIds = new Set(base.dependencies.functions.map((d) => d.id));
  for (const iface of provides.interfaces) {
    for (const ref of iface.functions) {
      if (!fnIds.has(ref.id) && !depFnIds.has(ref.id)) {
        diagnostics.push(
          diagnostic(
            'error',
            'INTERFACE_FUNCTION_MISSING',
            `interface "${iface.id}" references function "${ref.id}" which is neither provided nor a declared dependency`,
            { file: fileOf('interfaces', iface.id) },
          ),
        );
      }
    }
  }
  if (diagnostics.some((d) => d.severity === 'error')) {
    throw new CompilerError('VALIDATION_FAILED', 'discovered definitions are invalid', {
      diagnostics,
    });
  }

  const grants = deriveRequestedGrants({
    functionGrants: functions.flatMap((f) => f.grants),
    functionIds: functions.map((f) => f.id),
    viewIds: (base.views ?? []).map((v) => v.id),
    existing: base.grants,
  });

  const httpRoutes = byId(apiRoutes.map((r) => r.route));
  const manifest: AppManifest = {
    ...base,
    provides: { ...base.provides, functions, schemas, interfaces, events, workflows },
    grants,
    ...(httpRoutes.length > 0 ? { httpRoutes } : {}),
  };

  const validation = validateManifest(manifest);
  if (!validation.ok) {
    throw new CompilerError('VALIDATION_FAILED', 'merged manifest failed validation', {
      diagnostics: [
        ...diagnostics,
        ...validation.diagnostics.map((d) =>
          diagnostic('error', d.code, `${d.path}: ${d.message}`),
        ),
      ],
    });
  }

  const schemaIrs = new Map<string, SchemaIR>(baseSchemas.map((s) => [s.id, s]));
  for (const s of defs.schemas) schemaIrs.set(s.definition.id, canonicalizeSchema(s.definition));

  const workflowIrs = new Map<string, WorkflowIR>(baseWorkflows.map((w) => [w.id, w]));
  for (const w of defs.workflows) {
    if (w.definition.workflow !== undefined) {
      workflowIrs.set(w.definition.id, canonicalizeWorkflow(w.definition.workflow));
    }
  }

  return {
    manifest,
    schemas: [...schemaIrs.values()],
    workflows: [...workflowIrs.values()],
    diagnostics,
  };
}
