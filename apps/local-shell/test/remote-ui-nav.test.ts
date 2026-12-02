import { describe, expect, it } from 'vitest';
import { remoteViewKey, visibleRemoteViews, visibleViews, type ViewId } from '../src/nav';

describe('visibleRemoteViews (Apps group gating)', () => {
  const views = [
    { appId: 'demo', viewId: 'home', title: 'Demo Home', navLabel: 'Home' },
    { appId: 'demo', viewId: 'settings', title: 'Demo Settings' },
  ];

  it('hides remote views when ui capability is missing', () => {
    expect(
      visibleRemoteViews({
        capabilities: [{ id: 'apps', status: 'available' }],
        views,
      }),
    ).toEqual([]);
  });

  it('hides remote views when ui is unavailable/simulated', () => {
    expect(
      visibleRemoteViews({
        capabilities: [{ id: 'ui', status: 'unavailable' }],
        views,
      }),
    ).toEqual([]);
    expect(
      visibleRemoteViews({
        capabilities: [{ id: 'ui', status: 'simulated' }],
        views,
      }),
    ).toEqual([]);
  });

  it('hides the Apps group when the endpoint reports no views', () => {
    expect(
      visibleRemoteViews({
        capabilities: [{ id: 'ui', status: 'available' }],
        views: [],
      }),
    ).toEqual([]);
  });

  it('lists mountable views when ui is available and endpoint returns views', () => {
    const shown = visibleRemoteViews({
      capabilities: [{ id: 'ui', status: 'available' }],
      views,
    });
    expect(shown).toHaveLength(2);
    expect(shown[0]).toEqual({
      key: remoteViewKey('demo', 'home'),
      appId: 'demo',
      viewId: 'home',
      title: 'Demo Home',
      navLabel: 'Home',
    });
    expect(shown[1]?.navLabel).toBe('Demo Settings');
  });

  it('does not affect builtin visibleViews gating', () => {
    const implemented = new Set<ViewId>(['workspace', 'logs', 'settings']);
    const shown = visibleViews({
      capabilities: [{ id: 'ui', status: 'available' }],
      permissions: ['workspace/logs:read'],
      implemented,
    });
    expect(shown.map((v) => v.id)).toEqual(['workspace', 'logs', 'settings']);
  });
});
