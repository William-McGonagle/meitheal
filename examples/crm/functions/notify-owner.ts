import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';

/** Simulated local notification — never sends external email (Phase 16.04). */
export const notifyOwner = defineFunction({
  id: 'crm.notify-owner',
  version: '1.0.0',
  input: z.object({
    customerId: z.string(),
    invoiceId: z.string(),
    channel: z.enum(['email-sim']).default('email-sim'),
    subject: z.string().max(200).optional(),
  }),
  output: z.object({
    queued: z.literal(true),
    simulated: z.literal(true),
    customerId: z.string(),
    invoiceId: z.string(),
  }),
  access: { grants: [] },
  requires: [{ id: 'log' }],
  handler: async (rawCtx, input) => {
    const ctx = rawCtx as FunctionCtx;
    ctx.log.info('crm.notify-owner.simulated', {
      customerId: input.customerId,
      invoiceId: input.invoiceId,
      channel: input.channel ?? 'email-sim',
      subject: input.subject ?? 'Invoice follow-up',
      simulated: true,
    });
    return {
      queued: true as const,
      simulated: true as const,
      customerId: input.customerId,
      invoiceId: input.invoiceId,
    };
  },
});
