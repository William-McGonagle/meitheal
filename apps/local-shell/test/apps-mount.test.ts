import { describe, expect, it } from 'vitest';
import { appsPathToCatalog, catalogToAppsPath, pickHomeRoute } from '../src/apps-mount';

describe('apps-mount', () => {
  it('picks the shortest static route as home', () => {
    expect(
      pickHomeRoute([
        {
          appId: 'crm',
          viewId: 'profile',
          title: 'Profile',
          route: '/customers/:customerId',
        },
        { appId: 'crm', viewId: 'list', title: 'Customers', route: '/customers' },
      ]),
    ).toBe('/customers');
  });

  it('maps apps UI / onto catalog home and children onto /:id', () => {
    expect(appsPathToCatalog('/', '/customers')).toBe('/customers');
    expect(appsPathToCatalog('/0001', '/customers')).toBe('/customers/0001');
    expect(catalogToAppsPath('/customers', '/customers')).toBe('/');
    expect(catalogToAppsPath('/customers/0001', '/customers')).toBe('/0001');
  });
});
