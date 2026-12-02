import type { JsonValue } from '@meitheal/contracts';
import { COMPONENT_TYPES } from '@meitheal/ui-protocol';
import type { ZodType } from 'zod';
import { ManifestAuthoringError } from './errors.js';
import { zodToJsonSchema, type ManifestJsonSchema } from './json-schema.js';
import {
  MAX_SLOT_ACTIONS,
  MAX_SLOT_CONTRIBUTIONS,
  MAX_SURFACE_SLOTS,
  RESERVED_PREFIX,
  SURFACE_SLOT_PATTERN,
} from './limits.js';

/** Where a slot lives on a page and how the trusted host lays contributions out. */
export const SLOT_KINDS = [
  'content',
  'toolbar',
  'sidebar-panel',
  'dashboard-widget',
  'record-tab',
  'row-action',
] as const;
export type SlotKind = (typeof SLOT_KINDS)[number];

/** `one`: at most one contribution renders (lowest order wins, the rest are reported as overflow). */
export const SLOT_MULTIPLICITIES = ['one', 'many'] as const;
export type SlotMultiplicity = (typeof SLOT_MULTIPLICITIES)[number];

export const DEFAULT_SLOT_MAX = 8;

/** Action ids (same grammar as UI protocol action ids). */
const ACTION_ID = /^[a-z][a-z0-9_-]{0,63}(\.[a-z][a-z0-9_-]{0,63}){0,7}$/;

/**
 * Convenience component sets for `accepts`. The accepted set applies to EVERY node of a contribution
 * (layout helpers included), so presets list the structural components too.
 */
export const SLOT_ACCEPTS = {
  /** Plain read-only content. */
  text: ['Box', 'Stack', 'HStack', 'VStack', 'Text', 'Heading', 'Label', 'Badge', 'Divider'],
  /** Buttons / links only (toolbars, row actions). */
  actions: ['Box', 'HStack', 'Button', 'Link'],
  /** Panels: text, lists, tables and simple forms. */
  panel: [
    'Box',
    'Stack',
    'HStack',
    'VStack',
    'Grid',
    'Card',
    'Divider',
    'Text',
    'Heading',
    'Label',
    'Badge',
    'Banner',
    'Alert',
    'EmptyState',
    'Spinner',
    'List',
    'Table',
    'Field',
    'Form',
    'TextInput',
    'NumberInput',
    'TextArea',
    'Select',
    'Checkbox',
    'Switch',
    'DateInput',
    'Button',
    'Link',
  ],
} as const satisfies Record<string, readonly string[]>;

export interface SlotActionInput {
  readonly id: string;
  readonly description?: string;
  /** Payload contract for the action (Zod → bounded JSON Schema). Omitted = no payload. */
  readonly input?: ZodType;
}

export interface SlotDefinitionInput {
  /** Stable slot id; part of the interface contract. */
  readonly id: string;
  readonly kind: SlotKind;
  /** Component types contributions may use (every node). */
  readonly accepts: readonly string[];
  readonly multiplicity?: SlotMultiplicity;
  /** Upper bound on rendered contributions for `many` (default 8). */
  readonly max?: number;
  /** Required slots cannot be removed by a compatible interface version. */
  readonly required?: boolean;
  /** Host actions contributions in this slot may request. */
  readonly actions?: readonly SlotActionInput[];
}

export interface ManifestSlotAction {
  readonly id: string;
  readonly description?: string;
  readonly inputSchema?: ManifestJsonSchema;
}

export interface ManifestSlot {
  readonly id: string;
  readonly kind: SlotKind;
  readonly accepts: readonly string[];
  readonly multiplicity: SlotMultiplicity;
  readonly max: number;
  readonly required: boolean;
  readonly actions: readonly ManifestSlotAction[];
}

export function parseSlotDefinitions(
  input: readonly SlotDefinitionInput[] | undefined,
  path: string,
): readonly ManifestSlot[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    throw new ManifestAuthoringError('slots must be an array', path);
  }
  if (input.length > MAX_SURFACE_SLOTS) {
    throw new ManifestAuthoringError(`slots exceed limit of ${MAX_SURFACE_SLOTS}`, path);
  }
  const seen = new Set<string>();
  const out: ManifestSlot[] = [];
  for (let i = 0; i < input.length; i++) {
    const p = `${path}[${i}]`;
    const slot = input[i];
    if (slot === null || typeof slot !== 'object' || Array.isArray(slot)) {
      throw new ManifestAuthoringError('slot must be an object', p);
    }
    if (typeof slot.id !== 'string' || !SURFACE_SLOT_PATTERN.test(slot.id)) {
      throw new ManifestAuthoringError(`invalid slot id "${String(slot.id)}"`, `${p}.id`);
    }
    if (slot.id.startsWith(RESERVED_PREFIX)) {
      throw new ManifestAuthoringError(
        `slot id uses reserved prefix "${RESERVED_PREFIX}"`,
        `${p}.id`,
      );
    }
    if (seen.has(slot.id)) {
      throw new ManifestAuthoringError(`duplicate slot id "${slot.id}"`, `${p}.id`);
    }
    seen.add(slot.id);
    if (!SLOT_KINDS.includes(slot.kind)) {
      throw new ManifestAuthoringError(
        `slot kind must be one of ${SLOT_KINDS.join(', ')}`,
        `${p}.kind`,
      );
    }
    if (!Array.isArray(slot.accepts) || slot.accepts.length === 0) {
      throw new ManifestAuthoringError('slot accepts must be a non-empty array', `${p}.accepts`);
    }
    const known = new Set<string>(COMPONENT_TYPES);
    const accepts: string[] = [];
    for (let j = 0; j < slot.accepts.length; j++) {
      const type = slot.accepts[j];
      if (typeof type !== 'string' || !known.has(type)) {
        throw new ManifestAuthoringError(
          `unknown component type "${String(type)}"`,
          `${p}.accepts[${j}]`,
        );
      }
      if (!accepts.includes(type)) accepts.push(type);
    }
    accepts.sort();
    const multiplicity = slot.multiplicity ?? 'many';
    if (!SLOT_MULTIPLICITIES.includes(multiplicity)) {
      throw new ManifestAuthoringError(
        `slot multiplicity must be one of ${SLOT_MULTIPLICITIES.join(', ')}`,
        `${p}.multiplicity`,
      );
    }
    let max = multiplicity === 'one' ? 1 : DEFAULT_SLOT_MAX;
    if (slot.max !== undefined) {
      if (!Number.isInteger(slot.max) || slot.max < 1 || slot.max > MAX_SLOT_CONTRIBUTIONS) {
        throw new ManifestAuthoringError(
          `slot max must be an integer 1..${MAX_SLOT_CONTRIBUTIONS}`,
          `${p}.max`,
        );
      }
      if (multiplicity === 'one' && slot.max !== 1) {
        throw new ManifestAuthoringError('a multiplicity "one" slot has max 1', `${p}.max`);
      }
      max = slot.max;
    }
    if (slot.required !== undefined && typeof slot.required !== 'boolean') {
      throw new ManifestAuthoringError('slot required must be a boolean', `${p}.required`);
    }
    const actions: ManifestSlotAction[] = [];
    if (slot.actions !== undefined) {
      if (!Array.isArray(slot.actions) || slot.actions.length > MAX_SLOT_ACTIONS) {
        throw new ManifestAuthoringError(
          `slot actions must be an array of at most ${MAX_SLOT_ACTIONS}`,
          `${p}.actions`,
        );
      }
      const seenActions = new Set<string>();
      for (let j = 0; j < slot.actions.length; j++) {
        const a = slot.actions[j];
        const ap = `${p}.actions[${j}]`;
        if (a === null || typeof a !== 'object') {
          throw new ManifestAuthoringError('slot action must be an object', ap);
        }
        if (typeof a.id !== 'string' || !ACTION_ID.test(a.id)) {
          throw new ManifestAuthoringError(`invalid slot action id "${String(a.id)}"`, `${ap}.id`);
        }
        if (seenActions.has(a.id)) {
          throw new ManifestAuthoringError(`duplicate slot action "${a.id}"`, `${ap}.id`);
        }
        seenActions.add(a.id);
        if (
          a.description !== undefined &&
          (typeof a.description !== 'string' || a.description.length > 256)
        ) {
          throw new ManifestAuthoringError('slot action description must be ≤ 256', ap);
        }
        const entry: { id: string; description?: string; inputSchema?: ManifestJsonSchema } = {
          id: a.id,
        };
        if (a.description !== undefined) entry.description = a.description;
        if (a.input !== undefined) entry.inputSchema = zodToJsonSchema(a.input, `${ap}.input`);
        actions.push(entry);
      }
      actions.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    }
    out.push({
      id: slot.id,
      kind: slot.kind,
      accepts,
      multiplicity,
      max,
      required: slot.required === true,
      actions,
    });
  }
  return out;
}

export type { JsonValue };
