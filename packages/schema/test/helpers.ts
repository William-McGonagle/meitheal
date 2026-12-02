import {
  canonicalizeSchema,
  check,
  defineSchema,
  table,
  t,
  type SchemaDefinition,
  type SchemaIR,
} from '../src/index.js';

export function basicCustomers(version = '1.0.0'): SchemaDefinition {
  return defineSchema({
    id: 'crm.customers',
    version,
    tables: {
      customers: table('customers', {
        id: 'tbl_customer',
        primaryKey: ['fld_id'],
        fields: {
          id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
          name: t.text({ id: 'fld_name' }),
          email: t.text({ id: 'fld_email' }).nullable().unique(),
          balance: t.decimal({ id: 'fld_balance', precision: 19, scale: 4 }).default('0'),
          status: t.enum({ id: 'fld_status', values: ['active', 'inactive'] }).default('active'),
          active: t.boolean({ id: 'fld_active' }).default(true),
          count: t.integer({ id: 'fld_count' }).default(0),
          big: t.bigint({ id: 'fld_big' }).default('0'),
          meta: t.json({ id: 'fld_meta' }).nullable(),
          createdAt: t.timestamp({ id: 'fld_created' }).default('now'),
          birthday: t.date({ id: 'fld_birthday' }).nullable(),
        },
        indexes: [{ id: 'idx_name', fields: ['fld_name'] }],
        checks: [{ id: 'chk_balance', constraint: check.gte('fld_balance', '0') }],
      }),
    },
  });
}

export function irFrom(def: SchemaDefinition = basicCustomers()): SchemaIR {
  return canonicalizeSchema(def);
}

export function twoTableSchema(): SchemaDefinition {
  return defineSchema({
    id: 'crm.graph',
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
      people: table('people', {
        id: 'tbl_person',
        primaryKey: ['fld_person_id'],
        fields: {
          id: t.uuid({ id: 'fld_person_id' }).unique(),
          orgId: t
            .uuid({ id: 'fld_person_org' })
            .nullable()
            .references({ kind: 'same-db', tableId: 'tbl_org', onDelete: 'set-null' }),
          ownerId: t.uuid({ id: 'fld_person_owner' }).references({ kind: 'platform-user' }),
          remoteId: t.uuid({ id: 'fld_person_remote' }).references({
            kind: 'cross-db',
            schemaId: 'crm.other',
            tableId: 'tbl_remote',
          }),
        },
      }),
    },
  });
}
