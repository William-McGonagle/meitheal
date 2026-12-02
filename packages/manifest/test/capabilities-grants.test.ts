import { describe, expect, it } from 'vitest';
import {
  grantsCover,
  isKnownCapabilityId,
  KNOWN_CAPABILITY_IDS,
  parseManifestGrant,
  parseManifestGrants,
} from '../src/index.js';

describe('capabilities allowlist', () => {
  it('lists known capabilities', () => {
    expect(KNOWN_CAPABILITY_IDS).toContain('db');
    expect(KNOWN_CAPABILITY_IDS).toContain('auth');
    expect(KNOWN_CAPABILITY_IDS).toContain('ui');
  });

  it('isKnownCapabilityId', () => {
    expect(isKnownCapabilityId('db')).toBe(true);
    expect(isKnownCapabilityId('telepathy')).toBe(false);
  });
});

describe('grants', () => {
  it('parses a valid grant and normalizes operations', () => {
    const g = parseManifestGrant(
      { resource: 'db/notes/table/tbl_note', operations: ['create', 'read'] },
      'g',
    );
    expect(g.operations).toEqual(['create', 'read']);
  });

  it('grantsCover requires matching resource and ops', () => {
    const have = parseManifestGrants(
      [{ resource: 'db/notes', operations: ['read', 'create'] }],
      'g',
    );
    expect(grantsCover(have, [{ resource: 'db/notes', operations: ['read'] }])).toBe(true);
    expect(grantsCover(have, [{ resource: 'db/notes', operations: ['delete'] }])).toBe(false);
    expect(grantsCover(have, [{ resource: 'db/other', operations: ['read'] }])).toBe(false);
  });

  it('rejects invalid resource pattern', () => {
    expect(() =>
      parseManifestGrant({ resource: 'crm.customers', operations: ['read'] }, 'g'),
    ).toThrow(/invalid resource/);
  });
});
