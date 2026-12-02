import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import {
  clearImplementationChoice,
  getContributionSetting,
  getImplementationChoice,
  listContributionSettings,
  openControlDb,
  setContributionSetting,
  setImplementationChoice,
} from '../src/index.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iface-comp-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const key = { appId: 'notes', extensionId: 'notes.ext', contributionId: 'panel' };

describe('contribution settings', () => {
  it('upserts partial patches, keeps unspecified fields, survives reopen', () => {
    const path = join(dir, 'c.sqlite');
    const first = openControlDb(path);
    expect(getContributionSetting(first.db, key.appId, key.extensionId, key.contributionId)).toBe(
      undefined,
    );
    setContributionSetting(first.db, key, { enabled: false }, 'usr_owner');
    setContributionSetting(
      first.db,
      key,
      { order: 5, roles: ['viewer', 'owner', 'owner'] },
      'usr_owner',
    );
    const row = getContributionSetting(first.db, key.appId, key.extensionId, key.contributionId);
    expect(row).toMatchObject({ enabled: false, order: 5, roles: ['owner', 'viewer'] });
    first.db.close();

    const second = openControlDb(path);
    expect(listContributionSettings(second.db)).toHaveLength(1);
    const cleared = setContributionSetting(
      second.db,
      key,
      { order: null, roles: null },
      'usr_owner',
    );
    expect(cleared).toMatchObject({ enabled: false, order: null, roles: null });
    second.db.close();
  });

  it('validates input', () => {
    const { db } = openControlDb(join(dir, 'c.sqlite'));
    expect(() => setContributionSetting(db, key, { order: 5000 }, 'u')).toThrow(PlatformError);
    expect(() => setContributionSetting(db, key, { roles: ['Bad Role'] }, 'u')).toThrow(
      PlatformError,
    );
    expect(() => setContributionSetting(db, { ...key, appId: '' }, { enabled: true }, 'u')).toThrow(
      PlatformError,
    );
    db.close();
  });
});

describe('implementation choice', () => {
  it('sets, replaces and clears the owner choice per interface', () => {
    const { db } = openControlDb(join(dir, 'c.sqlite'));
    expect(getImplementationChoice(db, 'crm.account-page')).toBe(undefined);
    setImplementationChoice(
      db,
      { interfaceId: 'crm.account-page', appId: 'crm', viewId: 'a' },
      'u',
    );
    setImplementationChoice(
      db,
      { interfaceId: 'crm.account-page', appId: 'alt', viewId: 'b' },
      'u',
    );
    expect(getImplementationChoice(db, 'crm.account-page')).toMatchObject({
      appId: 'alt',
      viewId: 'b',
    });
    expect(clearImplementationChoice(db, 'crm.account-page')).toBe(true);
    expect(clearImplementationChoice(db, 'crm.account-page')).toBe(false);
    db.close();
  });
});
