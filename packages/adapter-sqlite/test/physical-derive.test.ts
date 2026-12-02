import { canonicalizeSchema, check, defineSchema, table, t } from '@meitheal/schema';
import { describe, expect, it } from 'vitest';
import { derivePhysicalSchema } from '../src/physical-derive.js';
import { REVISION_COLUMN } from '../src/physical.js';

const ir = canonicalizeSchema(
  defineSchema({
    id: 'crm.demo',
    version: '1.0.0',
    tables: {
      orgs: table('orgs', {
        id: 'tbl_org',
        primaryKey: ['fld_org_id'],
        fields: {
          id: t.uuid({ id: 'fld_org_id' }).unique(),
          name: t.text({ id: 'fld_org_name' }),
        },
      }),
      customers: table('customers', {
        id: 'tbl_customer',
        primaryKey: ['fld_id'],
        fields: {
          id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
          name: t.text({ id: 'fld_name' }),
          balance: t.decimal({ id: 'fld_balance', precision: 19, scale: 4 }).default('0'),
          status: t.enum({ id: 'fld_status', values: ['active', 'inactive'] }).default('active'),
          orgId: t
            .uuid({ id: 'fld_org' })
            .nullable()
            .references({ kind: 'same-db', tableId: 'tbl_org', onDelete: 'set-null' }),
          meta: t.json({ id: 'fld_meta' }).nullable(),
        },
        indexes: [{ id: 'idx_name', fields: ['fld_name'] }],
        checks: [{ id: 'chk_balance', constraint: check.gte('fld_balance', '0') }],
      }),
    },
  }),
);

describe('derivePhysicalSchema', () => {
  it('maps IR types, nullability, unique, PK, and physical names deterministically', () => {
    const physical = derivePhysicalSchema(ir, 2);
    expect(physical.schemaId).toBe('crm.demo');
    expect(physical.generation).toBe(2);
    expect(physical.tables['tbl_customer']!.table).toBe('tbl_customer_g2');
    expect(physical.tables['tbl_customer']!.primaryKey).toEqual(['fld_id']);
    expect(physical.tables['tbl_customer']!.fields['fld_balance']).toMatchObject({
      column: 'fld_balance',
      nullable: false,
      unique: false,
      type: { type: 'decimal', precision: 19, scale: 4 },
    });
    expect(physical.tables['tbl_customer']!.fields['fld_org']).toMatchObject({
      nullable: true,
      type: { type: 'uuid', nullable: true },
    });
    expect(physical.tables['tbl_customer']!.fields['fld_status']!.type).toEqual({
      type: 'enum',
      values: ['active', 'inactive'],
    });
    expect(REVISION_COLUMN).toBe('_platform_rev');
    expect(derivePhysicalSchema(ir, 2)).toEqual(physical);
  });

  it('rejects non-positive generation', () => {
    expect(() => derivePhysicalSchema(ir, 0)).toThrow(/generation/);
  });
});
