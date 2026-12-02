/**
 * Navigation is derived, never hand-listed: a feature appears only when the runner reports its capability
 * as `available` AND the shell has a real view registered for it. Unfinished features therefore stay hidden
 * (spec 02.07) without anyone remembering to remove a menu entry, and a capability that is "available"
 * but has no shell view yet is also hidden rather than shown as an empty page.
 */

export type ViewId =
  | 'workspace'
  | 'apps'
  | 'releases'
  | 'databases'
  | 'schemas'
  | 'functions'
  | 'interfaces'
  | 'workflows'
  | 'logs'
  | 'settings';

export interface ViewDefinition {
  id: ViewId;
  label: string;
  /** Capability that must be `available` for this view to exist. Core views have none. */
  capability?: string;
  /** Permission ("resource:operation") the server must report for the user; undefined = any signed-in user. */
  permission?: string;
}

/** Every view the product will eventually have, in navigation order. */
export const ALL_VIEWS: readonly ViewDefinition[] = [
  { id: 'workspace', label: 'Workspace' },
  {
    id: 'apps',
    label: 'Apps',
    capability: 'apps',
    permission: 'workspace/apps:read',
  },
  {
    id: 'releases',
    label: 'Releases',
    capability: 'apps',
    permission: 'workspace/releases:read',
  },
  {
    id: 'databases',
    label: 'Databases',
    capability: 'databases',
    permission: 'workspace/databases:read',
  },
  {
    id: 'schemas',
    label: 'Schemas',
    capability: 'schemas',
    permission: 'workspace/schemas:read',
  },
  {
    id: 'functions',
    label: 'Functions',
    capability: 'functions',
    permission: 'workspace/functions:read',
  },
  {
    id: 'interfaces',
    label: 'Interfaces',
    capability: 'interfaces',
    permission: 'workspace/interfaces:read',
  },
  {
    id: 'workflows',
    label: 'Workflows',
    capability: 'workflows',
    permission: 'workspace/workflows:read',
  },
  { id: 'logs', label: 'Logs', permission: 'workspace/logs:read' },
  { id: 'settings', label: 'Settings' },
];

export interface CapabilityLike {
  id: string;
  status: string;
}

export function visibleViews(input: {
  capabilities: readonly CapabilityLike[];
  /** Effective permissions reported by the runner's policy engine (`/api/access`). */
  permissions: readonly string[];
  /** Views that have a real implementation in this build of the shell. */
  implemented: ReadonlySet<ViewId>;
}): ViewDefinition[] {
  const available = new Set(
    input.capabilities.filter((c) => c.status === 'available').map((c) => c.id),
  );
  return ALL_VIEWS.filter((view) => {
    if (!input.implemented.has(view.id)) return false;
    if (view.capability !== undefined && !available.has(view.capability)) return false;
    if (view.permission !== undefined && !input.permissions.includes(view.permission)) return false;
    return true;
  });
}

/** Catalog entry from GET /api/ui/views (mountable remote UI pages). */
export interface RemoteUiViewCatalogItem {
  readonly appId: string;
  readonly viewId: string;
  readonly title: string;
  readonly navLabel?: string;
  readonly route?: string;
  readonly implementsInterface?: string;
  readonly uiMode?: 'protocol' | 'react-guest';
  readonly version?: string;
  readonly guestUrl?: string;
}

export interface RemoteViewNavItem {
  readonly key: string;
  readonly appId: string;
  readonly viewId: string;
  readonly title: string;
  readonly navLabel: string;
}

export function remoteViewKey(appId: string, viewId: string): string {
  return `remote:${appId}/${viewId}`;
}

/**
 * Apps navigation group: mountable remote views appear only when capability `ui`
 * is available AND the runner reports at least one view from `/api/ui/views`.
 */
export function visibleRemoteViews(input: {
  capabilities: readonly CapabilityLike[];
  views: readonly RemoteUiViewCatalogItem[];
}): RemoteViewNavItem[] {
  const uiAvailable = input.capabilities.some((c) => c.id === 'ui' && c.status === 'available');
  if (!uiAvailable) return [];
  if (input.views.length === 0) return [];
  return input.views.map((v) => ({
    key: remoteViewKey(v.appId, v.viewId),
    appId: v.appId,
    viewId: v.viewId,
    title: v.title,
    navLabel: v.navLabel ?? v.title,
  }));
}
