import { describe, expect, it } from 'vitest';
import { ALL_VIEWS, visibleViews, type ViewId } from '../src/nav';

const implemented = new Set<ViewId>([
  'workspace',
  'logs',
  'settings',
  'databases',
  'schemas',
  'apps',
  'releases',
  'functions',
  'interfaces',
]);
const OWNER = [
  'workspace:read',
  'workspace/logs:read',
  'workspace/users:read',
  'workspace/databases:read',
  'workspace/schemas:read',
  'workspace/apps:read',
  'workspace/releases:read',
  'workspace/functions:read',
  'workspace/interfaces:read',
  'workspace/workflows:read',
];
const PERMS: Record<string, string[]> = {
  owner: OWNER,
  developer: [
    'workspace:read',
    'workspace/logs:read',
    'workspace/databases:read',
    'workspace/schemas:read',
    'workspace/apps:read',
    'workspace/releases:read',
    'workspace/functions:read',
    'workspace/interfaces:read',
    'workspace/workflows:read',
  ],
  member: ['workspace:read'],
  viewer: ['workspace:read'],
};
const none = { capabilities: [], implemented };
const ids = (views: Array<{ id: string }>) => views.map((v) => v.id);
const featureCaps = [
  { id: 'databases', status: 'available' },
  { id: 'schemas', status: 'available' },
  { id: 'apps', status: 'available' },
  { id: 'functions', status: 'available' },
  { id: 'interfaces', status: 'available' },
];

describe('visibleViews (hide unfinished features)', () => {
  it('shows only real core views when nothing else is available', () => {
    expect(ids(visibleViews({ ...none, permissions: OWNER }))).toEqual([
      'workspace',
      'logs',
      'settings',
    ]);
  });

  it('hides a feature whose capability is unavailable or simulated, even if the view exists', () => {
    const all = new Set<ViewId>(ALL_VIEWS.map((v) => v.id));
    const caps = [
      { id: 'databases', status: 'unavailable' },
      { id: 'schemas', status: 'simulated' },
    ];
    const shown = ids(visibleViews({ capabilities: caps, permissions: OWNER, implemented: all }));
    expect(shown).not.toContain('databases');
    expect(shown).not.toContain('schemas');
  });

  it('hides an available capability until the shell has a real view for it', () => {
    const coreOnly = new Set<ViewId>(['workspace', 'logs', 'settings']);
    const caps = [{ id: 'databases', status: 'available' }];
    expect(
      ids(visibleViews({ capabilities: caps, permissions: OWNER, implemented: coreOnly })),
    ).not.toContain('databases');
    const withView = new Set<ViewId>([...coreOnly, 'databases']);
    expect(
      ids(visibleViews({ capabilities: caps, permissions: OWNER, implemented: withView })),
    ).toContain('databases');
  });

  it('gates views on server-reported permissions: members and viewers do not see logs', () => {
    for (const role of ['member', 'viewer']) {
      expect(ids(visibleViews({ ...none, permissions: PERMS[role] ?? [] }))).toEqual([
        'workspace',
        'settings',
      ]);
    }
    expect(ids(visibleViews({ ...none, permissions: PERMS['developer'] ?? [] }))).toContain('logs');
    expect(ids(visibleViews({ ...none, permissions: [] }))).toEqual(['workspace', 'settings']);
  });

  it('gates databases, schemas, apps, releases and functions on workspace inventory permissions', () => {
    const shownOwner = ids(
      visibleViews({ capabilities: featureCaps, permissions: OWNER, implemented }),
    );
    expect(shownOwner).toContain('databases');
    expect(shownOwner).toContain('schemas');
    expect(shownOwner).toContain('apps');
    expect(shownOwner).toContain('releases');
    expect(shownOwner).toContain('functions');

    const shownDev = ids(
      visibleViews({
        capabilities: featureCaps,
        permissions: PERMS['developer'] ?? [],
        implemented,
      }),
    );
    expect(shownDev).toContain('databases');
    expect(shownDev).toContain('schemas');
    expect(shownDev).toContain('apps');
    expect(shownDev).toContain('releases');
    expect(shownDev).toContain('functions');

    for (const role of ['member', 'viewer']) {
      const shown = ids(
        visibleViews({
          capabilities: featureCaps,
          permissions: PERMS[role] ?? [],
          implemented,
        }),
      );
      expect(shown, role).not.toContain('databases');
      expect(shown, role).not.toContain('schemas');
      expect(shown, role).not.toContain('apps');
      expect(shown, role).not.toContain('releases');
      expect(shown, role).not.toContain('functions');
      expect(shown, role).toEqual(['workspace', 'settings']);
    }
  });

  it('keeps navigation order stable and never lists duplicates', () => {
    const all = new Set<ViewId>(ALL_VIEWS.map((v) => v.id));
    const caps = ['apps', 'databases', 'schemas', 'functions', 'interfaces', 'workflows'].map(
      (id) => ({
        id,
        status: 'available',
      }),
    );
    const shown = ids(visibleViews({ capabilities: caps, permissions: OWNER, implemented: all }));
    expect(shown).toEqual(ALL_VIEWS.map((v) => v.id));
    expect(new Set(shown).size).toBe(shown.length);
  });
});
