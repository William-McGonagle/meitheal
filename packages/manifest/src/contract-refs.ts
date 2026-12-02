import { freezeDeep } from './freeze.js';
import type { AppManifest } from './manifest-types.js';
import type { VersionedDependency } from './dependencies.js';
import type { CapabilityRequirement } from './capabilities.js';

export interface ContractRef {
  readonly kind: 'function' | 'event' | 'interface' | 'schema' | 'workflow' | 'app' | 'capability';
  readonly id: string;
  readonly version?: string;
  readonly range?: string;
  readonly digest?: string;
  readonly direction: 'provides' | 'requires';
  readonly optional?: boolean;
}

/**
 * List exactly what the app provides and requires for the Phase 08 resolver.
 */
export function contractRefs(manifest: AppManifest): readonly ContractRef[] {
  const refs: ContractRef[] = [];

  for (const f of manifest.provides.functions) {
    refs.push({
      kind: 'function',
      id: f.id,
      version: f.version,
      digest: f.inputDigest,
      direction: 'provides',
    });
  }
  for (const e of manifest.provides.events) {
    refs.push({
      kind: 'event',
      id: e.id,
      version: e.version,
      digest: e.payloadDigest,
      direction: 'provides',
    });
  }
  for (const i of manifest.provides.interfaces) {
    refs.push({
      kind: 'interface',
      id: i.id,
      version: i.version,
      direction: 'provides',
    });
  }
  for (const s of manifest.provides.schemas) {
    refs.push({
      kind: 'schema',
      id: s.id,
      version: s.version,
      digest: s.digest,
      direction: 'provides',
    });
  }
  for (const w of manifest.provides.workflows) {
    refs.push({
      kind: 'workflow',
      id: w.id,
      version: w.version,
      direction: 'provides',
    });
  }

  const pushDeps = (kind: ContractRef['kind'], deps: readonly VersionedDependency[]): void => {
    for (const d of deps) {
      refs.push({
        kind,
        id: d.id,
        range: d.range,
        direction: 'requires',
        optional: d.optional,
      });
    }
  };

  pushDeps('app', manifest.dependencies.apps);
  pushDeps('schema', manifest.dependencies.schemas);
  pushDeps('function', manifest.dependencies.functions);
  pushDeps('event', manifest.dependencies.events);
  pushDeps('interface', manifest.dependencies.interfaces);

  for (const c of manifest.requires) {
    const ref: ContractRef = {
      kind: 'capability',
      id: c.id,
      direction: 'requires',
    };
    if (c.minProtocol !== undefined) {
      (ref as { version?: string }).version = c.minProtocol;
    }
    refs.push(ref);
  }

  // Stable order: direction, kind, id
  refs.sort((a, b) => {
    if (a.direction !== b.direction) return a.direction < b.direction ? -1 : 1;
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return freezeDeep(refs) as readonly ContractRef[];
}

export type { CapabilityRequirement };
