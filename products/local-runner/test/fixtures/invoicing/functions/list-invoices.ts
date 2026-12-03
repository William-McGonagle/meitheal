import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { mapInvoice } from './_shared.js';

export const listInvoices = defineFunction({
  id: 'finance.invoices.list',
  version: '1.0.0',
  input: z.object({
    customerId: z.string().min(1).max(64),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  output: z.object({
    rows: z.array(
      z.object({
        id: z.string(),
        customerId: z.string(),
        amountCents: z.number(),
        status: z.string(),
        createdAt: z.string(),
        paidAt: z.string().nullable(),
      }),
    ),
  }),
  access: {
    grants: [{ resource: 'db/finance/table/tbl_invoice', operations: ['read'] }],
  },
  requires: [{ id: 'db' }],
  handler: async (rawCtx, input) => {
    const ctx = rawCtx as FunctionCtx;
    const result = (await ctx.db('finance', 'finance.invoices@1.0.0').execute({
      op: 'findMany',
      table: 'tbl_invoice',
      limit: input.limit ?? 50,
    })) as { rows?: Record<string, unknown>[] };
    const rows = (result?.rows ?? [])
      .map(mapInvoice)
      .filter((r) => r.customerId === input.customerId);
    return { rows };
  },
});
