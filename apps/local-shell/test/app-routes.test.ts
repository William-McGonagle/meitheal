import { describe, expect, it } from 'vitest';
import { matchAppRoute, parsePlatformPath, platformPath } from '../src/app-routes';

describe('app-routes', () => {
  it('matches dynamic app routes and extracts params', () => {
    const match = matchAppRoute('/customers/abc-123', [
      {
        appId: 'crm',
        viewId: 'crm.customer.page',
        title: 'Customer',
        route: '/customers/:customerId',
        implementsInterface: 'crm.customer.profile',
      },
    ]);
    expect(match?.params).toEqual({ customerId: 'abc-123' });
    expect(match?.entry.viewId).toBe('crm.customer.page');
  });

  it('parses /_platform paths', () => {
    expect(parsePlatformPath('/_platform')).toBe('workspace');
    expect(parsePlatformPath('/_platform/apps')).toBe('apps');
    expect(platformPath('logs')).toBe('/_platform/logs');
  });
});
