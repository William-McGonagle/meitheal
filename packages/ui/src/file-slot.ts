/**
 * File-route slot contribution authoring (`slots/.../slot.tsx`).
 * Produces a view plus contribution metadata that the compiler merges into extensions.
 */

import { authoringError } from './errors.js';
import { defineView, type DefineViewInput, type DefinedView } from './view.js';

export interface DefineSlotInput<S extends Record<string, unknown>> extends DefineViewInput<S> {
  readonly title: string;
  /** Target interface surface + slot id. */
  readonly target: {
    readonly interface: string;
    readonly range: string;
    readonly slot: string;
  };
  /**
   * Contribution id within the extension (defaults to the last path segment of the slots folder
   * when discovered, or `id`'s final dotted segment).
   */
  readonly contributionId?: string;
  /** Extension id (defaults to `file-slot.<contributionId>`). */
  readonly extensionId?: string;
  readonly order?: number;
  readonly roles?: readonly string[];
}

export interface DefinedSlot<
  S extends Record<string, unknown> = Record<string, unknown>,
> extends DefinedView<S> {
  readonly __kind: 'slot';
  readonly title: string;
  readonly target: {
    readonly interface: string;
    readonly range: string;
    readonly slot: string;
  };
  readonly contributionId: string;
  readonly extensionId: string;
  readonly order: number;
  readonly roles?: readonly string[];
}

/**
 * Define a slot contribution view for file-based discovery.
 */
/**
 * Attach slot contribution metadata to an existing {@link defineView} result.
 */
export function asSlot<S extends Record<string, unknown>>(
  view: DefinedView<S>,
  meta: {
    readonly title: string;
    readonly target: {
      readonly interface: string;
      readonly range: string;
      readonly slot: string;
    };
    readonly contributionId?: string;
    readonly extensionId?: string;
    readonly order?: number;
    readonly roles?: readonly string[];
  },
): DefinedSlot<S> {
  if (typeof meta.title !== 'string' || meta.title.length === 0 || meta.title.length > 128) {
    throw authoringError('slot title must be a non-empty string ≤ 128');
  }
  const contributionId =
    meta.contributionId ??
    (view.id.includes('.') ? view.id.slice(view.id.lastIndexOf('.') + 1) : view.id);
  const extensionId = meta.extensionId ?? `file-slot.${contributionId}`;
  return {
    ...view,
    __kind: 'slot',
    title: meta.title,
    target: meta.target,
    contributionId,
    extensionId,
    order: meta.order ?? 100,
    ...(meta.roles !== undefined ? { roles: meta.roles } : {}),
  };
}

export function defineSlot<S extends Record<string, unknown>>(
  input: DefineSlotInput<S>,
): DefinedSlot<S> {
  if (typeof input.title !== 'string' || input.title.length === 0 || input.title.length > 128) {
    throw authoringError('slot title must be a non-empty string ≤ 128');
  }
  const target = input.target;
  if (
    target === null ||
    typeof target !== 'object' ||
    typeof target.interface !== 'string' ||
    target.interface.length === 0 ||
    typeof target.range !== 'string' ||
    target.range.length === 0 ||
    typeof target.slot !== 'string' ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(target.slot)
  ) {
    throw authoringError('slot target requires interface, range, and slot id');
  }

  const view = defineView(input);
  const contributionId =
    input.contributionId ??
    (view.id.includes('.') ? view.id.slice(view.id.lastIndexOf('.') + 1) : view.id);
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(contributionId)) {
    throw authoringError(`invalid contribution id "${contributionId}"`);
  }
  const extensionId = input.extensionId ?? `file-slot.${contributionId}`;
  const order = input.order ?? 100;

  return {
    ...view,
    __kind: 'slot',
    title: input.title,
    target: {
      interface: target.interface,
      range: target.range,
      slot: target.slot,
    },
    contributionId,
    extensionId,
    order,
    ...(input.roles !== undefined ? { roles: input.roles } : {}),
  };
}
