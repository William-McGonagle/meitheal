import { AppId, EventContractId, FunctionId, InterfaceId, SchemaId } from '@meitheal/contracts';
import { ManifestAuthoringError } from './errors.js';
import { MAX_APP_DEPENDENCIES, MAX_CONTRACT_DEPENDENCIES, RESERVED_PREFIX } from './limits.js';
import { isValidBoundedRange } from './semver-range.js';

export interface VersionedDependency {
  readonly id: string;
  readonly range: string;
  readonly optional: boolean;
}

export interface ManifestDependencies {
  readonly apps: readonly VersionedDependency[];
  readonly schemas: readonly VersionedDependency[];
  readonly functions: readonly VersionedDependency[];
  readonly events: readonly VersionedDependency[];
  readonly interfaces: readonly VersionedDependency[];
}

export interface ManifestDependenciesInput {
  readonly apps?: readonly {
    readonly id: string;
    readonly range: string;
    readonly optional?: boolean;
  }[];
  readonly schemas?: readonly {
    readonly id: string;
    readonly range: string;
    readonly optional?: boolean;
  }[];
  readonly functions?: readonly {
    readonly id: string;
    readonly range: string;
    readonly optional?: boolean;
  }[];
  readonly events?: readonly {
    readonly id: string;
    readonly range: string;
    readonly optional?: boolean;
  }[];
  readonly interfaces?: readonly {
    readonly id: string;
    readonly range: string;
    readonly optional?: boolean;
  }[];
}

type IdParser = { safeParse: (v: unknown) => { success: true; data: string } | { success: false } };

function parseDepList(
  input: readonly { id: string; range: string; optional?: boolean }[] | undefined,
  path: string,
  parser: IdParser,
  max: number,
): readonly VersionedDependency[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    throw new ManifestAuthoringError('dependency list must be an array', path);
  }
  if (input.length > max) {
    throw new ManifestAuthoringError(`dependency list exceeds limit of ${max}`, path);
  }
  const seen = new Set<string>();
  const out: VersionedDependency[] = [];
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (item === null || typeof item !== 'object') {
      throw new ManifestAuthoringError('dependency must be an object', `${path}[${i}]`);
    }
    const idResult = parser.safeParse(item.id);
    if (!idResult.success) {
      throw new ManifestAuthoringError(`invalid dependency id`, `${path}[${i}].id`);
    }
    if (idResult.data.toLowerCase().startsWith(RESERVED_PREFIX)) {
      throw new ManifestAuthoringError(`dependency id uses reserved prefix`, `${path}[${i}].id`);
    }
    if (typeof item.range !== 'string' || !isValidBoundedRange(item.range)) {
      throw new ManifestAuthoringError(`invalid dependency range`, `${path}[${i}].range`);
    }
    if (seen.has(idResult.data)) {
      throw new ManifestAuthoringError(
        `duplicate dependency "${idResult.data}"`,
        `${path}[${i}].id`,
      );
    }
    seen.add(idResult.data);
    out.push({
      id: idResult.data,
      range: item.range,
      optional: item.optional === true,
    });
  }
  return out;
}

export function parseDependencies(
  input: ManifestDependenciesInput | undefined,
  path: string,
): ManifestDependencies {
  if (input === undefined) {
    return { apps: [], schemas: [], functions: [], events: [], interfaces: [] };
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ManifestAuthoringError('dependencies must be an object', path);
  }
  return {
    apps: parseDepList(input.apps, `${path}.apps`, AppId, MAX_APP_DEPENDENCIES),
    schemas: parseDepList(input.schemas, `${path}.schemas`, SchemaId, MAX_CONTRACT_DEPENDENCIES),
    functions: parseDepList(
      input.functions,
      `${path}.functions`,
      FunctionId,
      MAX_CONTRACT_DEPENDENCIES,
    ),
    events: parseDepList(
      input.events,
      `${path}.events`,
      EventContractId,
      MAX_CONTRACT_DEPENDENCIES,
    ),
    interfaces: parseDepList(
      input.interfaces,
      `${path}.interfaces`,
      InterfaceId,
      MAX_CONTRACT_DEPENDENCIES,
    ),
  };
}
