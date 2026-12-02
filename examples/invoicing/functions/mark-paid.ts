import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { mapInvoice } from './_shared.js';

export const markPaid = defineFunction({
  id: 'finance.invoices.mark-paid',
  version: '1.0.0',
  input: z.object({ invoiceId: z.string().min(1).max(64) }),
  output: z.object({
    id: z.string(),
    customerId: z.string(),
    amountCents: z.number(),
    status: z.literal('paid'),
    paidAt: z.string(),
    eventId: z.string(),
  }),
  access: {
    grants: [{ resource: 'db/finance/table/tbl_invoice', operations: ['read', 'update'] }],
  },
  requires: [{ id: 'db' }, { id: 'events' }],
  handler: async (rawCtx, input) => {
    const ctx = rawCtx as FunctionCtx;
    const found = (await ctx.db('finance', 'finance.invoices@1.0.0').execute({
      op: 'findById',
      table: 'tbl_invoice',
      id: { type: 'uuid', value: input.invoiceId },
    })) as { kind?: string; row?: Record<string, unknown> } | null;
    const row = found?.kind === 'row' && found.row ? mapInvoice(found.row) : null;
    if (!row) throw new Error(`Invoice not found: ${input.invoiceId}`);
    const paidAt = new Date().toISOString();
    await ctx.db('finance', 'finance.invoices@1.0.0').execute({
      op: 'update',
      table: 'tbl_invoice',
      id: { type: 'uuid', value: input.invoiceId },
      data: {
        fld_status: { type: 'text', value: 'paid' },
        fld_paid_at: { type: 'text', value: paidAt },
      },
    });
    const emitted = await ctx.events.emit('invoice.paid', {
      invoiceId: row.id,
      customerId: row.customerId,
      amountCents: row.amountCents,
      paidAt,
    });
    const eventId =
      emitted && typeof emitted === 'object' && 'id' in emitted && typeof emitted.id === 'string'
        ? emitted.id
        : `evt_${row.id}`;
    return {
      id: row.id,
      customerId: row.customerId,
      amountCents: row.amountCents,
      status: 'paid' as const,
      paidAt,
      eventId,
    };
  },
});
