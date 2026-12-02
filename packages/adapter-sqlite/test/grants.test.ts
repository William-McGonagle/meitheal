import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_GRANTS,
  bootstrapOwner,
  createGrant,
  createPersona,
  listGrants,
  openControlDb,
  revokeGrant,
  seedBuiltinGrants,
  type Clock,
} from '../src/index.js';

let dir: string;
let db: DatabaseSync;
const clock: Clock = { now: () => new Date('2026-06-01T12:00:00.000Z') };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'grants-'));
  db = openControlDb(join(dir, 'control.sqlite')).db;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('built-in grants', () => {
  it('seeds idempotently and never resurrects a revoked built-in', () => {
    seedBuiltinGrants(db, clock);
    seedBuiltinGrants(db, clock);
    expect(listGrants(db)).toHaveLength(BUILTIN_GRANTS.length);
    revokeGrant(db, 'grant_builtin_viewer_interface', clock);
    seedBuiltinGrants(db, clock);
    expect(listGrants(db).some((g) => g.id === 'grant_builtin_viewer_interface')).toBe(false);
    expect(listGrants(db, { includeRevoked: true })).toHaveLength(BUILTIN_GRANTS.length);
  });

  it('does not grant application functions or databases to non-owner roles', () => {
    for (const g of BUILTIN_GRANTS.filter((x) => x.role !== 'owner')) {
      expect(g.resource.startsWith('function/'), g.id).toBe(false);
      expect(g.operations.includes('invoke'), g.id).toBe(false);
      expect(
        g.operations.some((o) => ['create', 'update', 'delete'].includes(o)),
        g.id,
      ).toBe(false);
    }
  });
});

describe('custom grants', () => {
  it('validates resources, operations, fields and subjects', () => {
    const owner = bootstrapOwner(db, { displayName: 'Ada', clock }).user;
    const base = { subjectKind: 'user' as const, subjectId: owner.id, createdBy: owner.id, clock };
    const ok = createGrant(db, {
      ...base,
      resource: 'function/crm.customers.list',
      operations: ['invoke'],
    });
    expect(ok.id).toMatch(/^grant_[0-9a-f]{24}$/);
    expect(ok.revokedAt).toBeNull();

    const bad = (patch: object, message: RegExp) =>
      expect(() =>
        createGrant(db, { ...base, resource: 'db/crm', operations: ['read'], ...patch }),
      ).toThrowError(message);
    bad({ resource: 'db/*/table/x' }, /Invalid resource/);
    bad({ resource: '../etc' }, /Invalid resource/);
    bad({ operations: [] }, /operations/);
    bad({ operations: ['sudo'] }, /operations/);
    bad({ fields: [] }, /field/);
    bad({ subjectId: 'usr_nobody00000000000000000000000000' }, /Unknown user/);
    bad({ subjectKind: 'role', subjectId: 'wizard' }, /Unknown role/);
    bad({ rowPredicate: { op: 'raw-sql', sql: '1=1' } }, /predicate/);
  });

  it('round-trips fields and predicates and revokes with a timestamp (history kept)', () => {
    const owner = bootstrapOwner(db, { displayName: 'Ada', clock }).user;
    const dev = createPersona(db, { displayName: 'Dee', role: 'developer', clock });
    const g = createGrant(db, {
      subjectKind: 'user',
      subjectId: dev.id,
      resource: 'db/crm/table/customers',
      operations: ['read', 'update'],
      fields: ['fld_name'],
      createdBy: owner.id,
      clock,
    });
    expect(listGrants(db).find((x) => x.id === g.id)).toMatchObject({
      id: g.id,
      fields: ['fld_name'],
      operations: ['read', 'update'],
    });
    revokeGrant(db, g.id, clock);
    revokeGrant(db, g.id, clock); // idempotent
    // Migration 0005 seeds grant_builtin_developer_functions; custom grant is gone.
    expect(listGrants(db).some((x) => x.id === g.id)).toBe(false);
    const all = listGrants(db, { includeRevoked: true });
    expect(all.find((x) => x.id === g.id)?.revokedAt).toBe('2026-06-01T12:00:00.000Z');
    expect(() => revokeGrant(db, 'grant_missing', clock)).toThrowError(/Unknown grant/);
  });
});
