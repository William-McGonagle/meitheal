import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { newId } from './_shared.js';

export const createInvoice = defineFunction({
  id: 'finance.invoices.create',
  version: '1.0.0',
  input: z.object({
    id: z.string().min(1).max(64).optional(),
    customerId: z.string().min(1).max(64),
    amountCents: z.number().int().positive(),
  }),
  output: z.object({
    id: z.string(),
    customerId: z.string(),
    amountCents: z.number(),
    status: z.enum(['draft', 'open', 'paid']),
    createdAt: z.string(),
  }),
  access: {
    grants: [{ resource: 'db/finance/table/tbl_invoice', operations: ['create', 'read'] }],
  },
  requires: [{ id: 'db' }],
  handler: async (rawCtx, input) => {
    const ctx = rawCtx as FunctionCtx;
    const id = input.id ?? newId();
    const createdAt = new Date().toISOString();
    await ctx.db('finance', 'finance.invoices@1.0.0').execute({
      op: 'create',
      table: 'tbl_invoice',
      data: {
        fld_id: { type: 'uuid', value: id },
        fld_customer: { type: 'uuid', value: input.customerId },
        fld_amount: { type: 'integer', value: input.amountCents },
        fld_status: { type: 'text', value: 'open' },
        fld_created: { type: 'text', value: createdAt },
        fld_paid_at: { type: 'null' },
      },
    });
    return {
      id,
      customerId: input.customerId,
      amountCents: input.amountCents,
      status: 'open' as const,
      createdAt,
    };
  },
});
