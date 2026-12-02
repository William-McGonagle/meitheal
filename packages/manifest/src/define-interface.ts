import { FunctionId, InterfaceId, isValidVersion } from '@meitheal/contracts';
import type { ZodType } from 'zod';
import { ManifestAuthoringError } from './errors.js';
import { freezeDeep } from './freeze.js';
import {
  parseInterfaceAdapters,
  type InterfaceAdapterInput,
  type ManifestInterfaceAdapter,
} from './interface-adapters.js';
import { zodToJsonSchema, type ManifestJsonSchema } from './json-schema.js';
import {
  MAX_INTERFACE_FUNCTIONS,
  MAX_ROUTE_LENGTH,
  MAX_ROUTE_PARAMS,
  MAX_SURFACE_SLOTS,
  RESERVED_PREFIX,
  SURFACE_SLOT_PATTERN,
} from './limits.js';
import { isValidBoundedRange } from './semver-range.js';
import { parseSlotDefinitions, type ManifestSlot, type SlotDefinitionInput } from './slots.js';

/** Route pattern for a page interface: `/customers/:customerId`. */
export const INTERFACE_ROUTE_PATTERN =
  /^\/[a-z0-9][a-z0-9-]{0,31}(\/([a-z0-9][a-z0-9-]{0,31}|:[a-zA-Z][a-zA-Z0-9]{0,31})){0,7}$/;

export const INTERFACE_KINDS = ['surface-slot', 'function-set'] as const;
export type InterfaceKind = (typeof INTERFACE_KINDS)[number];

export interface InterfaceFunctionRef {
  readonly id: string;
  readonly versionRange: string;
}

export interface InterfaceDefinitionInput {
  readonly id: string;
  readonly version: string;
  readonly kind: InterfaceKind;
  /** Function contracts this interface exposes (function-set) or references. */
  readonly functions?: readonly InterfaceFunctionRef[];
  /**
   * Named UI surface slots (strings only). Prefer `slots`, which carries kind, accepted component
   * types, multiplicity and action contracts. When both are given the ids must match.
   */
  readonly surfaceSlots?: readonly string[];
  /** Typed slot contracts (Phase 11). Only valid for `surface-slot` interfaces. */
  readonly slots?: readonly SlotDefinitionInput[];
  /** Typed context every implementation and extension receives (must be an object schema). */
  readonly context?: ZodType;
  /** Page route served by implementations of this interface (`/customers/:customerId`). */
  readonly route?: string;
  /** Adapters that keep extensions written for older contract versions working. */
  readonly adapters?: readonly InterfaceAdapterInput[];
}

/**
 * Minimal closed interface contract: id, version, kind, optional function refs and surface slots.
 */
export interface InterfaceDefinition {
  readonly id: string;
  readonly version: string;
  readonly kind: InterfaceKind;
  readonly functions: readonly InterfaceFunctionRef[];
  readonly surfaceSlots: readonly string[];
  /** Present only when authored with `slots`. */
  readonly slots?: readonly ManifestSlot[];
  readonly contextSchema?: ManifestJsonSchema;
  readonly route?: string;
  readonly adapters?: readonly ManifestInterfaceAdapter[];
  readonly __brand: 'InterfaceDefinition';
}

export function defineInterface(input: InterfaceDefinitionInput): InterfaceDefinition {
  if (input === null || typeof input !== 'object') {
    throw new ManifestAuthoringError('defineInterface input must be an object', 'interface');
  }

  const idResult = InterfaceId.safeParse(input.id);
  if (!idResult.success) {
    throw new ManifestAuthoringError(
      `interface id must be a lowercase dotted slug (got "${String(input.id)}")`,
      'interface.id',
    );
  }
  if (idResult.data.toLowerCase().startsWith(RESERVED_PREFIX)) {
    throw new ManifestAuthoringError(
      `interface id uses reserved prefix "${RESERVED_PREFIX}"`,
      'interface.id',
    );
  }

  if (typeof input.version !== 'string' || !isValidVersion(input.version)) {
    throw new ManifestAuthoringError(
      `interface version must be a valid semver (got "${String(input.version)}")`,
      'interface.version',
    );
  }

  if (input.kind !== 'surface-slot' && input.kind !== 'function-set') {
    throw new ManifestAuthoringError(
      `interface kind must be "surface-slot" or "function-set"`,
      'interface.kind',
    );
  }

  const functions: InterfaceFunctionRef[] = [];
  if (input.functions !== undefined) {
    if (!Array.isArray(input.functions)) {
      throw new ManifestAuthoringError('functions must be an array', 'interface.functions');
    }
    if (input.functions.length > MAX_INTERFACE_FUNCTIONS) {
      throw new ManifestAuthoringError(
        `functions exceed limit of ${MAX_INTERFACE_FUNCTIONS}`,
        'interface.functions',
      );
    }
    const seen = new Set<string>();
    for (let i = 0; i < input.functions.length; i++) {
      const ref = input.functions[i];
      if (ref === null || typeof ref !== 'object') {
        throw new ManifestAuthoringError(
          'function ref must be an object',
          `interface.functions[${i}]`,
        );
      }
      const fnId = FunctionId.safeParse(ref.id);
      if (!fnId.success) {
        throw new ManifestAuthoringError(
          `invalid function id "${String(ref.id)}"`,
          `interface.functions[${i}].id`,
        );
      }
      if (typeof ref.versionRange !== 'string' || !isValidBoundedRange(ref.versionRange)) {
        throw new ManifestAuthoringError(
          `invalid version range "${String(ref.versionRange)}"`,
          `interface.functions[${i}].versionRange`,
        );
      }
      if (seen.has(fnId.data)) {
        throw new ManifestAuthoringError(
          `duplicate function ref "${fnId.data}"`,
          `interface.functions[${i}].id`,
        );
      }
      seen.add(fnId.data);
      functions.push({ id: fnId.data, versionRange: ref.versionRange });
    }
  }

  const surfaceSlots: string[] = [];
  if (input.surfaceSlots !== undefined) {
    if (!Array.isArray(input.surfaceSlots)) {
      throw new ManifestAuthoringError('surfaceSlots must be an array', 'interface.surfaceSlots');
    }
    if (input.surfaceSlots.length > MAX_SURFACE_SLOTS) {
      throw new ManifestAuthoringError(
        `surfaceSlots exceed limit of ${MAX_SURFACE_SLOTS}`,
        'interface.surfaceSlots',
      );
    }
    const seen = new Set<string>();
    for (let i = 0; i < input.surfaceSlots.length; i++) {
      const slot = input.surfaceSlots[i];
      if (typeof slot !== 'string' || !SURFACE_SLOT_PATTERN.test(slot)) {
        throw new ManifestAuthoringError(
          `invalid surface slot "${String(slot)}"`,
          `interface.surfaceSlots[${i}]`,
        );
      }
      if (seen.has(slot)) {
        throw new ManifestAuthoringError(
          `duplicate surface slot "${slot}"`,
          `interface.surfaceSlots[${i}]`,
        );
      }
      seen.add(slot);
      surfaceSlots.push(slot);
    }
  }

  const slotDefs = parseSlotDefinitions(input.slots, 'interface.slots');
  if (slotDefs.length > 0) {
    if (input.kind !== 'surface-slot') {
      throw new ManifestAuthoringError(
        'only surface-slot interfaces declare slots',
        'interface.slots',
      );
    }
    const ids = slotDefs.map((s) => s.id);
    if (surfaceSlots.length > 0) {
      const same = surfaceSlots.length === ids.length && surfaceSlots.every((s) => ids.includes(s));
      if (!same) {
        throw new ManifestAuthoringError(
          'surfaceSlots must match slots[].id when both are declared',
          'interface.surfaceSlots',
        );
      }
    } else {
      surfaceSlots.push(...ids);
    }
  }

  let contextSchema: ManifestJsonSchema | undefined;
  if (input.context !== undefined) {
    if (input.kind !== 'surface-slot') {
      throw new ManifestAuthoringError(
        'only surface-slot interfaces declare context',
        'interface.context',
      );
    }
    contextSchema = zodToJsonSchema(input.context, 'interface.context');
    if (contextSchema['type'] !== 'object') {
      throw new ManifestAuthoringError(
        'interface context must be an object schema',
        'interface.context',
      );
    }
  }

  let route: string | undefined;
  if (input.route !== undefined) {
    if (input.kind !== 'surface-slot') {
      throw new ManifestAuthoringError(
        'only surface-slot interfaces declare a route',
        'interface.route',
      );
    }
    if (
      typeof input.route !== 'string' ||
      input.route.length > MAX_ROUTE_LENGTH ||
      !INTERFACE_ROUTE_PATTERN.test(input.route)
    ) {
      throw new ManifestAuthoringError(
        `invalid interface route "${String(input.route)}"`,
        'interface.route',
      );
    }
    const params = input.route
      .split('/')
      .filter((seg) => seg.startsWith(':'))
      .map((seg) => seg.slice(1));
    if (params.length > MAX_ROUTE_PARAMS || new Set(params).size !== params.length) {
      throw new ManifestAuthoringError(
        'route parameters must be unique and bounded',
        'interface.route',
      );
    }
    const props = (contextSchema?.['properties'] ?? {}) as { readonly [k: string]: unknown };
    for (const name of params) {
      if (!Object.prototype.hasOwnProperty.call(props, name)) {
        throw new ManifestAuthoringError(
          `route parameter ":${name}" must be a property of the interface context`,
          'interface.route',
        );
      }
    }
    route = input.route;
  }

  const adapters = parseInterfaceAdapters(input.adapters, 'interface.adapters');
  if (adapters.length > 0 && input.kind !== 'surface-slot') {
    throw new ManifestAuthoringError(
      'only surface-slot interfaces declare adapters',
      'interface.adapters',
    );
  }

  if (input.kind === 'surface-slot' && surfaceSlots.length === 0) {
    throw new ManifestAuthoringError(
      'surface-slot interfaces must declare at least one surfaceSlots entry',
      'interface.surfaceSlots',
    );
  }
  if (input.kind === 'function-set' && functions.length === 0) {
    throw new ManifestAuthoringError(
      'function-set interfaces must declare at least one functions entry',
      'interface.functions',
    );
  }

  return freezeDeep({
    id: idResult.data,
    version: input.version,
    kind: input.kind,
    functions,
    surfaceSlots,
    ...(slotDefs.length > 0 ? { slots: slotDefs } : {}),
    ...(contextSchema !== undefined ? { contextSchema } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(adapters.length > 0 ? { adapters } : {}),
    __brand: 'InterfaceDefinition',
  });
}

export interface InterfaceContractJson {
  readonly id: string;
  readonly version: string;
  readonly kind: InterfaceKind;
  readonly functions: readonly InterfaceFunctionRef[];
  readonly surfaceSlots: readonly string[];
  readonly slots?: readonly ManifestSlot[];
  readonly contextSchema?: ManifestJsonSchema;
  readonly contextDigest?: string;
  readonly route?: string;
  readonly adapters?: readonly ManifestInterfaceAdapter[];
}
