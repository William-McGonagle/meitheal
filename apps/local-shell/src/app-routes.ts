/**
 * Catalog-driven path matching for full-bleed app pages (ADR-0010).
 */

export interface AppRouteEntry {
  readonly appId: string;
  readonly viewId: string;
  readonly title: string;
  readonly route: string;
  readonly implementsInterface?: string;
  readonly uiMode?: 'protocol' | 'react-guest';
  readonly guestUrl?: string;
}

export interface AppRouteMatch {
  readonly entry: AppRouteEntry;
  readonly params: Record<string, string>;
}

/** Convert `/customers/:customerId` into a matcher. */
export function compileRoutePattern(route: string): {
  readonly regex: RegExp;
  readonly paramNames: readonly string[];
} {
  const paramNames: string[] = [];
  const parts = route.split('/').map((seg) => {
    if (seg.startsWith(':')) {
      paramNames.push(seg.slice(1));
      return '([^/]+)';
    }
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return { regex: new RegExp(`^${parts.join('/')}$`), paramNames };
}

export function matchAppRoute(
  pathname: string,
  entries: readonly AppRouteEntry[],
): AppRouteMatch | undefined {
  // Prefer longer / more specific patterns first.
  const sorted = [...entries].sort((a, b) => b.route.length - a.route.length);
  for (const entry of sorted) {
    const { regex, paramNames } = compileRoutePattern(entry.route);
    const m = regex.exec(pathname);
    if (!m) continue;
    const params: Record<string, string> = {};
    paramNames.forEach((name, i) => {
      params[name] = decodeURIComponent(m[i + 1] ?? '');
    });
    return { entry, params };
  }
  return undefined;
}

export const PLATFORM_PREFIX = '/_platform';

export function platformPath(viewId: string): string {
  return viewId === 'workspace' ? PLATFORM_PREFIX : `${PLATFORM_PREFIX}/${viewId}`;
}

export function parsePlatformPath(pathname: string): string | undefined {
  if (pathname === PLATFORM_PREFIX || pathname === `${PLATFORM_PREFIX}/`) return 'workspace';
  if (!pathname.startsWith(`${PLATFORM_PREFIX}/`)) return undefined;
  const rest = pathname.slice(PLATFORM_PREFIX.length + 1);
  if (!rest || rest.includes('/')) return undefined;
  return rest;
}
