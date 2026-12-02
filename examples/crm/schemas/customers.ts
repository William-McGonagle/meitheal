import { defineSchema, table, t } from '@meitheal/schema';

/**
 * crm.customers@1.0.0 — stable field ids used by Notes (pinned) and the v2 rename/map upgrade.
 * fld_name → companyName in v2; fld_active ↔ fld_status via explicit adapter.
 */
export const customersSchema = defineSchema({
  id: 'crm.customers',
  version: '1.0.0',
  tables: {
    customers: table('customers', {
      id: 'tbl_customer',
      primaryKey: ['fld_id'],
      fields: {
        id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
        name: t.text({ id: 'fld_name' }),
        active: t.boolean({ id: 'fld_active' }).default(true),
        ownerId: t.text({ id: 'fld_owner' }),
        email: t.text({ id: 'fld_email' }).nullable(),
      },
    }),
  },
});
