import { isAuthMode, type AuthMode } from './auth-mode.js';
import { ManifestAuthoringError } from './errors.js';
import { InterfaceId } from '@meitheal/contracts';
import { MAX_NAME_LENGTH, MAX_VIEWS, RESERVED_PREFIX } from './limits.js';
import { isValidBoundedRange } from './semver-range.js';

/**
 * Declared mountable view for shell discovery (Phase 10).
 * View `id` matches policy resource `interface/<id>` (read) and the backend `defineView` id.
 */
/** How the shell mounts this view (ADR-0012). Default `protocol`. */
export type ManifestViewUiMode = 'protocol' | 'react-guest';

export interface ManifestViewDeclare {
  readonly id: string;
  readonly title: string;
  readonly navLabel?: string;
  /**
   * Browser path for full-bleed app pages (`/customers/:customerId`).
   * Derived from routes/.../page.tsx file layout when using file-based routing (ADR-0010).
   */
  readonly route?: string;
  /**
   * Marks this view as a page implementation of an interface contract (Phase 11). The host composes
   * the interface's slots into this view's tree; extensions of that interface contribute to it.
   */
  readonly implements?: { readonly interface: string; readonly range: string };
  /**
   * `protocol` (default): serializable `@meitheal/ui` trees.
   * `react-guest`: cross-origin React iframe + postMessage bridge (requires `entryPoints.ui`).
   */
  readonly uiMode?: ManifestViewUiMode;
  /**
   * Page auth mode from a `"use no-auth"` / `"use session"` file directive (ADR-0013).
   * Omitted ≡ `session`. Persisted only when it differs from the default.
   */
  readonly authMode?: AuthMode;
}

/** Route pattern aligned with interface routes (`/customers/:customerId`). */
const VIEW_ROUTE_PATTERN =
  /^\/[a-z0-9][a-z0-9-]{0,31}(\/([a-z0-9][a-z0-9-]{0,31}|:[a-zA-Z][a-zA-Z0-9]{0,31})){0,7}$/;

/** Interface / view slug: dotted lowercase segments (mirrors policy `interface/<id>`). */
const VIEW_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}(\.[a-z][a-z0-9-]{0,63}){0,7}$/;

export function parseManifestViews(
  input: readonly ManifestViewDeclare[] | undefined,
  path: string,
): readonly ManifestViewDeclare[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    throw new ManifestAuthoringError('views must be an array', path);
  }
  if (input.length > MAX_VIEWS) {
    throw new ManifestAuthoringError(`views exceed limit of ${MAX_VIEWS}`, path);
  }
  const seen = new Set<string>();
  const out: ManifestViewDeclare[] = [];
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new ManifestAuthoringError('view entry must be an object', `${path}[${i}]`);
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec['id'] !== 'string' || !VIEW_ID_PATTERN.test(rec['id'])) {
      throw new ManifestAuthoringError(
        `invalid view id "${String(rec['id'])}"`,
        `${path}[${i}].id`,
      );
    }
    if (rec['id'].toLowerCase().startsWith(RESERVED_PREFIX)) {
      throw new ManifestAuthoringError(
        `view id uses reserved prefix "${RESERVED_PREFIX}"`,
        `${path}[${i}].id`,
      );
    }
    if (seen.has(rec['id'])) {
      throw new ManifestAuthoringError(`duplicate view id "${rec['id']}"`, `${path}[${i}].id`);
    }
    seen.add(rec['id']);
    if (
      typeof rec['title'] !== 'string' ||
      rec['title'].length === 0 ||
      rec['title'].length > MAX_NAME_LENGTH
    ) {
      throw new ManifestAuthoringError(
        'view title must be a non-empty string ≤ 128',
        `${path}[${i}].title`,
      );
    }
    let navLabel: string | undefined;
    if (rec['navLabel'] !== undefined) {
      if (
        typeof rec['navLabel'] !== 'string' ||
        rec['navLabel'].length === 0 ||
        rec['navLabel'].length > MAX_NAME_LENGTH
      ) {
        throw new ManifestAuthoringError(
          'view navLabel must be a non-empty string ≤ 128',
          `${path}[${i}].navLabel`,
        );
      }
      navLabel = rec['navLabel'];
    }
    let route: string | undefined;
    if (rec['route'] !== undefined) {
      if (typeof rec['route'] !== 'string' || !VIEW_ROUTE_PATTERN.test(rec['route'])) {
        throw new ManifestAuthoringError(
          `invalid view route "${String(rec['route'])}"`,
          `${path}[${i}].route`,
        );
      }
      route = rec['route'];
    }
    let impl: { interface: string; range: string } | undefined;
    if (rec['implements'] !== undefined) {
      const raw = rec['implements'];
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ManifestAuthoringError(
          'implements must be an object',
          `${path}[${i}].implements`,
        );
      }
      const r = raw as Record<string, unknown>;
      const iface = InterfaceId.safeParse(r['interface']);
      if (!iface.success) {
        throw new ManifestAuthoringError(
          `invalid implemented interface "${String(r['interface'])}"`,
          `${path}[${i}].implements.interface`,
        );
      }
      if (typeof r['range'] !== 'string' || !isValidBoundedRange(r['range'])) {
        throw new ManifestAuthoringError(
          'implements.range must be a bounded semver range',
          `${path}[${i}].implements.range`,
        );
      }
      impl = { interface: iface.data, range: r['range'] };
    }
    let uiMode: ManifestViewUiMode | undefined;
    if (rec['uiMode'] !== undefined) {
      if (rec['uiMode'] !== 'protocol' && rec['uiMode'] !== 'react-guest') {
        throw new ManifestAuthoringError(
          'uiMode must be "protocol" or "react-guest"',
          `${path}[${i}].uiMode`,
        );
      }
      uiMode = rec['uiMode'];
    }
    let authMode: AuthMode | undefined;
    if (rec['authMode'] !== undefined) {
      if (!isAuthMode(rec['authMode'])) {
        throw new ManifestAuthoringError(
          'authMode must be "session", "none" or "api-key"',
          `${path}[${i}].authMode`,
        );
      }
      authMode = rec['authMode'];
    }
    out.push({
      id: rec['id'],
      title: rec['title'],
      ...(navLabel !== undefined ? { navLabel } : {}),
      ...(route !== undefined ? { route } : {}),
      ...(impl !== undefined ? { implements: impl } : {}),
      ...(uiMode !== undefined ? { uiMode } : {}),
      ...(authMode !== undefined ? { authMode } : {}),
    });
  }
  return out;
}
