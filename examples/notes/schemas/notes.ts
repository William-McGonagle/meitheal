import { defineSchema, table, t } from '@meitheal/schema';

/** Own notes schema; customerId is a cross-DB reference to crm.customers. */
export const notesSchema = defineSchema({
  id: 'crm.notes',
  version: '1.0.0',
  tables: {
    notes: table('notes', {
      id: 'tbl_note',
      primaryKey: ['fld_id'],
      fields: {
        id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
        customerId: t.uuid({ id: 'fld_customer' }).references({
          kind: 'cross-db',
          schemaId: 'crm.customers',
          tableId: 'tbl_customer',
        }),
        body: t.text({ id: 'fld_body' }),
        authorId: t.text({ id: 'fld_author' }),
        createdAt: t.text({ id: 'fld_created' }),
      },
    }),
  },
});
