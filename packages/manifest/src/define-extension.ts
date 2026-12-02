import { InterfaceId } from '@meitheal/contracts';
import { ManifestAuthoringError } from './errors.js';
import { freezeDeep } from './freeze.js';
import {
  MAX_CONTRIBUTIONS_PER_EXTENSION,
  MAX_NAME_LENGTH,
  MAX_SLOT_ACTIONS,
  RESERVED_PREFIX,
  SURFACE_SLOT_PATTERN,
} from './limits.js';
import { isValidBoundedRange } from './semver-range.js';

/** Extension / view id: dotted lowercase segments (mirrors `interface/<id>` policy resources). */
export const EXTENSION_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}(\.[a-z][a-z0-9-]{0,63}){0,7}$/;
const CONTRIBUTION_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const ROLE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const ACTION_ID = /^[a-z][a-z0-9_-]{0,63}(\.[a-z][a-z0-9_-]{0,63}){0,7}$/;

export const DEFAULT_CONTRIBUTION_ORDER = 100;
export const DEFAULT_CONTRIBUTION_UI_PROTOCOL = '^1.0.0';
const MAX_ROLES = 16;

export interface ContributionInput {
  /** Stable id within the extension (used for owner visibility/order configuration). */
  readonly id: string;
  /** Slot id of the target interface contract. */
  readonly slot: string;
  /** Id of a view declared by THIS app; its UI-protocol tree is what the host composes. */
  readonly view: string;
  readonly title: string;
  /** Lower renders first. Owner configuration may override. Default 100. */
  readonly order?: number;
  /** Optional role allow-list (in addition to the policy check on `interface/<view>`). */
  readonly roles?: readonly string[];
  /** UI protocol range the contributed view is authored against. Default `^1.0.0`. */
  readonly uiProtocol?: string;
  /** Slot action contracts this contribution may request from the host. */
  readonly actions?: readonly string[];
}

export interface ExtensionDefinitionInput {
  readonly id: string;
  /** Interface contract being extended. The app must also declare it in `dependencies.interfaces`. */
  readonly interface: { readonly id: string; readonly range: string };
  readonly contributions: readonly ContributionInput[];
}

export interface ManifestContribution {
  readonly id: string;
  readonly slot: string;
  readonly view: string;
  readonly title: string;
  readonly order: number;
  readonly roles?: readonly string[];
  readonly uiProtocol: string;
  readonly actions?: readonly string[];
}

export interface ManifestExtension {
  readonly id: string;
  readonly interface: { readonly id: string; readonly range: string };
  readonly contributions: readonly ManifestContribution[];
}

export interface ExtensionDefinition extends ManifestExtension {
  readonly __brand: 'ExtensionDefinition';
}

/**
 * Declare how this app contributes UI to another app's interface. Contributions are protocol trees
 * produced by this app's own views — never React or DOM handed to the host.
 */
export function defineExtension(input: ExtensionDefinitionInput): ExtensionDefinition {
  if (input === null || typeof input !== 'object') {
    throw new ManifestAuthoringError('defineExtension input must be an object', 'extension');
  }
  if (typeof input.id !== 'string' || !EXTENSION_ID_PATTERN.test(input.id)) {
    throw new ManifestAuthoringError(
      `extension id must be a lowercase dotted slug (got "${String(input.id)}")`,
      'extension.id',
    );
  }
  if (input.id.startsWith(RESERVED_PREFIX)) {
    throw new ManifestAuthoringError(
      `extension id uses reserved prefix "${RESERVED_PREFIX}"`,
      'extension.id',
    );
  }
  const target = input.interface;
  if (target === null || typeof target !== 'object') {
    throw new ManifestAuthoringError('interface target is required', 'extension.interface');
  }
  const ifaceId = InterfaceId.safeParse(target.id);
  if (!ifaceId.success) {
    throw new ManifestAuthoringError(
      `invalid interface id "${String(target.id)}"`,
      'extension.interface.id',
    );
  }
  if (typeof target.range !== 'string' || !isValidBoundedRange(target.range)) {
    throw new ManifestAuthoringError(
      `interface range must be a bounded semver range (got "${String(target.range)}")`,
      'extension.interface.range',
    );
  }
  if (
    !Array.isArray(input.contributions) ||
    input.contributions.length === 0 ||
    input.contributions.length > MAX_CONTRIBUTIONS_PER_EXTENSION
  ) {
    throw new ManifestAuthoringError(
      `contributions must be an array of 1..${MAX_CONTRIBUTIONS_PER_EXTENSION}`,
      'extension.contributions',
    );
  }

  const seen = new Set<string>();
  const contributions: ManifestContribution[] = [];
  for (let i = 0; i < input.contributions.length; i++) {
    const p = `extension.contributions[${i}]`;
    const c = input.contributions[i];
    if (c === null || typeof c !== 'object' || Array.isArray(c)) {
      throw new ManifestAuthoringError('contribution must be an object', p);
    }
    if (typeof c.id !== 'string' || !CONTRIBUTION_ID_PATTERN.test(c.id)) {
      throw new ManifestAuthoringError(`invalid contribution id "${String(c.id)}"`, `${p}.id`);
    }
    if (seen.has(c.id)) {
      throw new ManifestAuthoringError(`duplicate contribution id "${c.id}"`, `${p}.id`);
    }
    seen.add(c.id);
    if (typeof c.slot !== 'string' || !SURFACE_SLOT_PATTERN.test(c.slot)) {
      throw new ManifestAuthoringError(`invalid slot id "${String(c.slot)}"`, `${p}.slot`);
    }
    if (typeof c.view !== 'string' || !EXTENSION_ID_PATTERN.test(c.view)) {
      throw new ManifestAuthoringError(`invalid view id "${String(c.view)}"`, `${p}.view`);
    }
    if (typeof c.title !== 'string' || c.title.length === 0 || c.title.length > MAX_NAME_LENGTH) {
      throw new ManifestAuthoringError(
        'contribution title must be a non-empty string ≤ 128',
        `${p}.title`,
      );
    }
    const order = c.order ?? DEFAULT_CONTRIBUTION_ORDER;
    if (!Number.isInteger(order) || order < -1000 || order > 1000) {
      throw new ManifestAuthoringError(
        'contribution order must be an integer -1000..1000',
        `${p}.order`,
      );
    }
    let roles: string[] | undefined;
    if (c.roles !== undefined) {
      if (!Array.isArray(c.roles) || c.roles.length === 0 || c.roles.length > MAX_ROLES) {
        throw new ManifestAuthoringError(`roles must be 1..${MAX_ROLES} role names`, `${p}.roles`);
      }
      roles = [];
      for (const role of c.roles) {
        if (typeof role !== 'string' || !ROLE_PATTERN.test(role)) {
          throw new ManifestAuthoringError(`invalid role "${String(role)}"`, `${p}.roles`);
        }
        if (!roles.includes(role)) roles.push(role);
      }
      roles.sort();
    }
    const uiProtocol = c.uiProtocol ?? DEFAULT_CONTRIBUTION_UI_PROTOCOL;
    if (typeof uiProtocol !== 'string' || !isValidBoundedRange(uiProtocol)) {
      throw new ManifestAuthoringError(
        'uiProtocol must be a bounded semver range',
        `${p}.uiProtocol`,
      );
    }
    let actions: string[] | undefined;
    if (c.actions !== undefined) {
      if (!Array.isArray(c.actions) || c.actions.length > MAX_SLOT_ACTIONS) {
        throw new ManifestAuthoringError(
          `actions must be an array of at most ${MAX_SLOT_ACTIONS}`,
          `${p}.actions`,
        );
      }
      actions = [];
      for (const action of c.actions) {
        if (typeof action !== 'string' || !ACTION_ID.test(action)) {
          throw new ManifestAuthoringError(`invalid action id "${String(action)}"`, `${p}.actions`);
        }
        if (!actions.includes(action)) actions.push(action);
      }
      actions.sort();
    }
    contributions.push({
      id: c.id,
      slot: c.slot,
      view: c.view,
      title: c.title,
      order,
      ...(roles !== undefined ? { roles } : {}),
      uiProtocol,
      ...(actions !== undefined && actions.length > 0 ? { actions } : {}),
    });
  }

  return freezeDeep({
    id: input.id,
    interface: { id: ifaceId.data, range: target.range },
    contributions,
    __brand: 'ExtensionDefinition',
  }) as ExtensionDefinition;
}
