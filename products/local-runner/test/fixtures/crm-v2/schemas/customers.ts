import { defineSchema, table, t } from '@meitheal/schema';

/**
 * crm.customers@2.0.0 — stable IDs preserved:
 * fld_name renamed name→companyName; fld_active replaced by fld_status (explicit map);
 * fld_industry added (nullable).
 */
export const customersSchema = defineSchema({
  id: 'crm.customers',
  version: '2.0.0',
  tables: {
    customers: table('customers', {
      id: 'tbl_customer',
      primaryKey: ['fld_id'],
      fields: {
        id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
        companyName: t.text({ id: 'fld_name' }),
        status: t.enum({
          id: 'fld_status',
          values: ['active', 'inactive', 'suspended'],
        }),
        industry: t.text({ id: 'fld_industry' }).nullable(),
        ownerId: t.text({ id: 'fld_owner' }),
        email: t.text({ id: 'fld_email' }).nullable(),
      },
    }),
  },
});
