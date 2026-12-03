import { defineSchema, table, t } from '@meitheal/schema';

/** finance.invoices@1.0.0 — lives on the `finance` logical DB (separate SQLite file). */
export const invoicesSchema = defineSchema({
  id: 'finance.invoices',
  version: '1.0.0',
  tables: {
    invoices: table('invoices', {
      id: 'tbl_invoice',
      primaryKey: ['fld_id'],
      fields: {
        id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
        customerId: t.uuid({ id: 'fld_customer' }).references({
          kind: 'cross-db',
          schemaId: 'crm.customers',
          tableId: 'tbl_customer',
        }),
        amountCents: t.integer({ id: 'fld_amount' }),
        status: t.enum({ id: 'fld_status', values: ['draft', 'open', 'paid'] }).default('open'),
        createdAt: t.text({ id: 'fld_created' }),
        paidAt: t.text({ id: 'fld_paid_at' }).nullable(),
      },
    }),
  },
});
