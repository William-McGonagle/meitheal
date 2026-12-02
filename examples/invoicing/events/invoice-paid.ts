import { z } from 'zod';
import { defineEvent } from '@meitheal/manifest';

export const invoicePaid = defineEvent({
  id: 'invoice.paid',
  version: '1.0.0',
  payload: z.object({
    invoiceId: z.string(),
    customerId: z.string(),
    amountCents: z.number().int(),
    paidAt: z.string(),
  }),
});
