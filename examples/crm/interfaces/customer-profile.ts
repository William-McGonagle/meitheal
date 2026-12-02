import { z } from 'zod';
import { defineInterface, SLOT_ACCEPTS } from '@meitheal/manifest';

/** Surface that Notes (sidebar) and Invoicing (record-tab) extend. */
export const customerProfile = defineInterface({
  id: 'crm.customer.profile',
  version: '1.0.0',
  kind: 'surface-slot',
  route: '/customers/:customerId',
  context: z.object({ customerId: z.string() }),
  slots: [
    {
      id: 'toolbar',
      kind: 'toolbar',
      accepts: SLOT_ACCEPTS.actions,
      multiplicity: 'many',
      max: 6,
      required: true,
    },
    {
      id: 'sidebar',
      kind: 'sidebar-panel',
      accepts: SLOT_ACCEPTS.panel,
      multiplicity: 'many',
      max: 4,
      actions: [{ id: 'refresh' }],
    },
    {
      id: 'tabs',
      kind: 'record-tab',
      accepts: SLOT_ACCEPTS.panel,
      multiplicity: 'many',
      max: 6,
    },
  ],
});
