import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { rowFromDb } from './_shared.js';

export const getCustomer = defineFunction({
  id: 'crm.customers.get',
  version: '2.0.0',
  input: z.object({ id: z.string().min(1).max(64) }),
  output: z.object({
    id: z.string(),
    companyName: z.string(),
    status: z.enum(['active', 'inactive', 'suspended']),
    industry: z.string().nullable(),
    ownerId: z.string(),
    email: z.string().nullable(),
  }),
  access: {
    grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['read'] }],
  },
  requires: [{ id: 'db' }],
  handler: async (rawCtx, input) => {
    const ctx = rawCtx as FunctionCtx;
    const result = (await ctx.db('crm', 'crm.customers@2.0.0').execute({
      op: 'findById',
      table: 'tbl_customer',
      id: { type: 'uuid', value: input.id },
    })) as { kind?: string; row?: Record<string, unknown> } | null;
    const row = rowFromDb(result?.kind === 'row' ? result.row : null);
    if (!row) throw new Error(`Customer not found: ${input.id}`);
    return row;
  },
});
