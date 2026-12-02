/**
 * File-route page authoring (`routes/.../page.tsx`).
 * Thin wrapper over {@link defineView} that carries route / nav metadata for compiler discovery.
 */

import { authoringError } from './errors.js';
import { defineView, type DefineViewInput, type DefinedView, type ViewContext } from './view.js';

const ROUTE_PATTERN =
  /^\/[a-z0-9][a-z0-9-]{0,31}(\/([a-z0-9][a-z0-9-]{0,31}|:[a-zA-Z][a-zA-Z0-9]{0,31})){0,7}$/;

export interface DefinePageInput<S extends Record<string, unknown>> extends DefineViewInput<S> {
  readonly title: string;
  readonly navLabel?: string;
  /**
   * Explicit route. When omitted, the compiler derives the route from the file path
   * (`routes/customers/[customerId]/page.tsx` → `/customers/:customerId`).
   */
  readonly route?: string;
  /** Marks this page as an implementation of an interface surface contract. */
  readonly implements?: { readonly interface: string; readonly range: string };
  /** ADR-0012: `protocol` (default) or `react-guest`. */
  readonly uiMode?: 'protocol' | 'react-guest';
}

export interface DefinedPage<
  S extends Record<string, unknown> = Record<string, unknown>,
> extends DefinedView<S> {
  readonly __kind: 'page';
  readonly title: string;
  readonly navLabel?: string;
  readonly route?: string;
  readonly implements?: { readonly interface: string; readonly range: string };
  readonly uiMode?: 'protocol' | 'react-guest';
}

/**
 * Define a mountable page view for file-based routing.
 * Protocol pages produce serializable trees; `uiMode: 'react-guest'` is metadata for the shell (ADR-0012).
 */
export function definePage<S extends Record<string, unknown>>(
  input: DefinePageInput<S>,
): DefinedPage<S> {
  if (typeof input.title !== 'string' || input.title.length === 0 || input.title.length > 128) {
    throw authoringError('page title must be a non-empty string ≤ 128');
  }
  if (input.navLabel !== undefined) {
    if (
      typeof input.navLabel !== 'string' ||
      input.navLabel.length === 0 ||
      input.navLabel.length > 128
    ) {
      throw authoringError('page navLabel must be a non-empty string ≤ 128');
    }
  }
  if (input.route !== undefined && !ROUTE_PATTERN.test(input.route)) {
    throw authoringError(`invalid page route "${input.route}"`);
  }
  if (input.implements !== undefined) {
    const impl = input.implements;
    if (
      typeof impl.interface !== 'string' ||
      impl.interface.length === 0 ||
      typeof impl.range !== 'string' ||
      impl.range.length === 0
    ) {
      throw authoringError('page implements requires interface id and range');
    }
  }

  const view = defineView(input);
  if (input.uiMode !== undefined && input.uiMode !== 'protocol' && input.uiMode !== 'react-guest') {
    throw authoringError('page uiMode must be "protocol" or "react-guest"');
  }

  return {
    ...view,
    __kind: 'page',
    title: input.title,
    ...(input.navLabel !== undefined ? { navLabel: input.navLabel } : {}),
    ...(input.route !== undefined ? { route: input.route } : {}),
    ...(input.implements !== undefined ? { implements: input.implements } : {}),
    ...(input.uiMode !== undefined ? { uiMode: input.uiMode } : {}),
  };
}

/**
 * Attach page metadata to an existing {@link defineView} result (migration / shared modules).
 */
export function asPage<S extends Record<string, unknown>>(
  view: DefinedView<S>,
  meta: {
    readonly title: string;
    readonly navLabel?: string;
    readonly route?: string;
    readonly implements?: { readonly interface: string; readonly range: string };
    readonly uiMode?: 'protocol' | 'react-guest';
  },
): DefinedPage<S> {
  if (typeof meta.title !== 'string' || meta.title.length === 0 || meta.title.length > 128) {
    throw authoringError('page title must be a non-empty string ≤ 128');
  }
  if (meta.route !== undefined && !ROUTE_PATTERN.test(meta.route)) {
    throw authoringError(`invalid page route "${meta.route}"`);
  }
  if (meta.uiMode !== undefined && meta.uiMode !== 'protocol' && meta.uiMode !== 'react-guest') {
    throw authoringError('page uiMode must be "protocol" or "react-guest"');
  }
  return {
    ...view,
    __kind: 'page',
    title: meta.title,
    ...(meta.navLabel !== undefined ? { navLabel: meta.navLabel } : {}),
    ...(meta.route !== undefined ? { route: meta.route } : {}),
    ...(meta.implements !== undefined ? { implements: meta.implements } : {}),
    ...(meta.uiMode !== undefined ? { uiMode: meta.uiMode } : {}),
  };
}

export type { ViewContext };
