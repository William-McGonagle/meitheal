/**
 * Map catalog routes onto the apps UI root.
 * Example: home `/customers` → `/`, child `/customers/:id` → `/:id`.
 */

import type { AppRouteEntry } from './app-routes';

/** Prefer the shortest static (no `:param`) routed page as the apps home. */
export function pickHomeRoute(entries: readonly AppRouteEntry[]): string | undefined {
  const staticRoutes = entries
    .map((e) => e.route)
    .filter((r) => !r.includes(':'))
    .sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  return staticRoutes[0];
}

/** Browser path on the apps UI → catalog route used for matching. */
export function appsPathToCatalog(pathname: string, homeRoute: string): string {
  const path = pathname === '' ? '/' : pathname;
  if (path === '/' || path === '') return homeRoute;
  if (homeRoute === '/') return path;
  if (path === homeRoute || path.startsWith(`${homeRoute}/`)) return path;
  // `/<rest>` under apps UI maps to `${homeRoute}/<rest>`
  return `${homeRoute}${path.startsWith('/') ? path : `/${path}`}`;
}

/** Catalog navigate target → path to show in the apps UI address bar. */
export function catalogToAppsPath(catalogPath: string, homeRoute: string): string {
  if (catalogPath === homeRoute) return '/';
  if (homeRoute !== '/' && catalogPath.startsWith(`${homeRoute}/`)) {
    const rest = catalogPath.slice(homeRoute.length);
    return rest.length > 0 ? rest : '/';
  }
  return catalogPath;
}
