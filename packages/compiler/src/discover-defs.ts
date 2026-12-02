/**
 * Auto-discover contract definitions by file convention (ADR-0013), like routes/slots:
 *
 * - `schemas/**`    → exports branded `SchemaDefinition`
 * - `functions/**`  → exports branded `FunctionDefinition` (+ optional top-of-file auth directive)
 * - `interfaces/**` → exports branded `InterfaceDefinition`
 * - `events/**`     → exports branded `EventDefinition`
 * - `workflows/**`  → exports branded `WorkflowRefDefinition` or `WorkflowDefinition` (wrapped)
 *
 * Discovery is by file location; definitions are recognised by their `__brand` at load time.
 * Test files (`*.test.*`, `*.spec.*`, `__tests__/`) and declaration files are skipped.
 */

import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  defineWorkflowRef,
  type AuthMode,
  type EventDefinition,
  type FunctionDefinition,
  type InterfaceDefinition,
  type WorkflowRefDefinition,
} from '@meitheal/manifest';
import type { SchemaDefinition } from '@meitheal/schema';
import type { WorkflowDefinition } from '@meitheal/workflows';
import { parseSourceDirectives } from './directives.js';
import { CompilerError, diagnostic } from './errors.js';
import { loadModuleExports, walkFiles } from './module-loader.js';
import type { ProjectLayout } from './project.js';

export type DefinitionKind = 'schemas' | 'functions' | 'interfaces' | 'events' | 'workflows';

const DEFINITION_DIRS: readonly DefinitionKind[] = [
  'schemas',
  'functions',
  'interfaces',
  'events',
  'workflows',
];
const SOURCE_FILE = /\.(?:ts|tsx|js|mjs)$/;
const NON_SOURCE = /(?:\.d\.ts|\.test\.[a-z]+|\.spec\.[a-z]+)$/;

export interface DiscoveredDefFile {
  readonly absPath: string;
  readonly relPath: string;
}

export interface DefinitionFileDiscovery {
  readonly schemas: readonly DiscoveredDefFile[];
  readonly functions: readonly DiscoveredDefFile[];
  readonly interfaces: readonly DiscoveredDefFile[];
  readonly events: readonly DiscoveredDefFile[];
  readonly workflows: readonly DiscoveredDefFile[];
}

/** List definition source files (no code is loaded or executed). */
export function discoverDefinitionFiles(project: ProjectLayout): DefinitionFileDiscovery {
  const out: Record<DefinitionKind, DiscoveredDefFile[]> = {
    schemas: [],
    functions: [],
    interfaces: [],
    events: [],
    workflows: [],
  };
  for (const kind of DEFINITION_DIRS) {
    const root = join(project.rootDir, kind);
    for (const abs of walkFiles(root, (name) => SOURCE_FILE.test(name) && !NON_SOURCE.test(name))) {
      const rel = relative(project.rootDir, abs).split(sep).join('/');
      if (rel.split('/').includes('__tests__')) continue;
      out[kind].push({ absPath: abs, relPath: rel });
    }
  }
  return out;
}

export interface DiscoveredFunction {
  readonly file: DiscoveredDefFile;
  readonly exportName: string;
  readonly definition: FunctionDefinition;
  /**
   * Effective auth mode: file directive, else `defineFunction({ auth })`, else `'session'`.
   */
  readonly authMode: AuthMode;
}

export interface DiscoveredSchema {
  readonly file: DiscoveredDefFile;
  readonly exportName: string;
  readonly definition: SchemaDefinition;
}

export interface DiscoveredInterface {
  readonly file: DiscoveredDefFile;
  readonly exportName: string;
  readonly definition: InterfaceDefinition;
}

export interface DiscoveredEvent {
  readonly file: DiscoveredDefFile;
  readonly exportName: string;
  readonly definition: EventDefinition;
}

export interface DiscoveredWorkflow {
  readonly file: DiscoveredDefFile;
  readonly exportName: string;
  readonly definition: WorkflowRefDefinition;
}

export interface LoadedDefinitions {
  readonly schemas: readonly DiscoveredSchema[];
  readonly functions: readonly DiscoveredFunction[];
  readonly interfaces: readonly DiscoveredInterface[];
  readonly events: readonly DiscoveredEvent[];
  readonly workflows: readonly DiscoveredWorkflow[];
}

function brandOf(value: unknown): unknown {
  return value !== null && typeof value === 'object'
    ? (value as { __brand?: unknown }).__brand
    : undefined;
}

function assertUniqueIds(kind: string, items: readonly { id: string; relPath: string }[]): void {
  const seen = new Map<string, string>();
  for (const item of items) {
    const prior = seen.get(item.id);
    if (prior !== undefined) {
      throw new CompilerError(
        'VALIDATION_FAILED',
        `duplicate ${kind} id "${item.id}" (${prior} and ${item.relPath})`,
        {
          diagnostics: [
            diagnostic(
              'error',
              'DISCOVERED_DUPLICATE_ID',
              `duplicate ${kind} id "${item.id}" discovered in ${prior} and ${item.relPath}; ` +
                'export each definition from exactly one file (no re-export barrels)',
              { file: item.relPath },
            ),
          ],
        },
      );
    }
    seen.set(item.id, item.relPath);
  }
}

function asWorkflowRef(value: unknown, relPath: string): WorkflowRefDefinition | undefined {
  const brand = brandOf(value);
  if (brand === 'WorkflowRefDefinition') {
    return value as WorkflowRefDefinition;
  }
  if (brand === 'WorkflowDefinition') {
    try {
      return defineWorkflowRef(value as WorkflowDefinition);
    } catch (err) {
      throw new CompilerError(
        'VALIDATION_FAILED',
        `${relPath}: invalid WorkflowDefinition for discovery`,
        {
          diagnostics: [
            diagnostic(
              'error',
              'DISCOVERED_WORKFLOW_INVALID',
              err instanceof Error ? err.message : String(err),
              { file: relPath },
            ),
          ],
          cause: err,
        },
      );
    }
  }
  return undefined;
}

/**
 * Load every discovered module and collect branded definitions.
 * Modules execute in-process: only call after trust approval (see `extractManifest`).
 */
export async function loadDiscoveredDefinitions(
  project: ProjectLayout,
): Promise<LoadedDefinitions> {
  const files = discoverDefinitionFiles(project);
  const schemas: DiscoveredSchema[] = [];
  const functions: DiscoveredFunction[] = [];
  const interfaces: DiscoveredInterface[] = [];
  const events: DiscoveredEvent[] = [];
  const workflows: DiscoveredWorkflow[] = [];

  for (const file of files.schemas) {
    const mod = await loadModuleExports(
      project,
      file.absPath,
      file.relPath,
      'DISCOVER_DEFS_BUNDLE',
    );
    for (const [exportName, value] of Object.entries(mod)) {
      if (brandOf(value) === 'SchemaDefinition') {
        schemas.push({ file, exportName, definition: value as SchemaDefinition });
      }
    }
  }

  for (const file of files.functions) {
    const mod = await loadModuleExports(
      project,
      file.absPath,
      file.relPath,
      'DISCOVER_DEFS_BUNDLE',
    );
    const entries = Object.entries(mod).filter(([, v]) => brandOf(v) === 'FunctionDefinition');
    if (entries.length === 0) continue;
    const directiveAuth = parseSourceDirectives(readFileSync(file.absPath, 'utf8')).authMode;
    for (const [exportName, value] of entries) {
      const definition = value as FunctionDefinition;
      functions.push({
        file,
        exportName,
        definition,
        authMode: directiveAuth ?? definition.auth ?? 'session',
      });
    }
  }

  for (const file of files.interfaces) {
    const mod = await loadModuleExports(
      project,
      file.absPath,
      file.relPath,
      'DISCOVER_DEFS_BUNDLE',
    );
    for (const [exportName, value] of Object.entries(mod)) {
      if (brandOf(value) === 'InterfaceDefinition') {
        interfaces.push({ file, exportName, definition: value as InterfaceDefinition });
      }
    }
  }

  for (const file of files.events) {
    const mod = await loadModuleExports(
      project,
      file.absPath,
      file.relPath,
      'DISCOVER_DEFS_BUNDLE',
    );
    for (const [exportName, value] of Object.entries(mod)) {
      if (brandOf(value) === 'EventDefinition') {
        events.push({ file, exportName, definition: value as EventDefinition });
      }
    }
  }

  for (const file of files.workflows) {
    const mod = await loadModuleExports(
      project,
      file.absPath,
      file.relPath,
      'DISCOVER_DEFS_BUNDLE',
    );
    for (const [exportName, value] of Object.entries(mod)) {
      const definition = asWorkflowRef(value, file.relPath);
      if (definition !== undefined) {
        workflows.push({ file, exportName, definition });
      }
    }
  }

  // `export default x` + `export { x }` of the same object in one file is one definition.
  const dedupe = <T extends { file: DiscoveredDefFile; definition: object }>(items: T[]): T[] => {
    const seen = new Set<object>();
    return items.filter((i) => {
      if (seen.has(i.definition)) return false;
      seen.add(i.definition);
      return true;
    });
  };
  const s = dedupe(schemas);
  const f = dedupe(functions);
  const i = dedupe(interfaces);
  const e = dedupe(events);
  // WorkflowRef wraps a WorkflowDefinition; dedupe by workflow id instead of object identity.
  const wSeen = new Set<object>();
  const w = workflows.filter((item) => {
    const key = item.definition.workflow ?? item.definition;
    if (wSeen.has(key)) return false;
    wSeen.add(key);
    return true;
  });

  assertUniqueIds(
    'schema',
    s.map((x) => ({ id: x.definition.id, relPath: x.file.relPath })),
  );
  assertUniqueIds(
    'function',
    f.map((x) => ({ id: x.definition.id, relPath: x.file.relPath })),
  );
  assertUniqueIds(
    'interface',
    i.map((x) => ({ id: x.definition.id, relPath: x.file.relPath })),
  );
  assertUniqueIds(
    'event',
    e.map((x) => ({ id: x.definition.id, relPath: x.file.relPath })),
  );
  assertUniqueIds(
    'workflow',
    w.map((x) => ({ id: x.definition.id, relPath: x.file.relPath })),
  );

  return { schemas: s, functions: f, interfaces: i, events: e, workflows: w };
}
