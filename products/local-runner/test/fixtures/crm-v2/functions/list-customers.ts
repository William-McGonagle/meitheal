import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { rowFromDb } from './_shared.js';

export const listCustomers = defineFunction({
  id: 'crm.customers.list',
  version: '2.0.0',
  input: z.object({ limit: z.number().int().min(1).max(100).optional() }),
  output: z.object({
    rows: z.array(
      z.object({
        id: z.string(),
        companyName: z.string(),
        status: z.enum(['active', 'inactive', 'suspended']),
        industry: z.string().nullable(),
        ownerId: z.string(),
        email: z.string().nullable(),
      }),
    ),
  }),
  access: {
    grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['read'] }],
  },
  requires: [{ id: 'db' }],
  handler: async (rawCtx, input) => {
    const ctx = rawCtx as FunctionCtx;
    const result = (await ctx.db('crm', 'crm.customers@2.0.0').execute({
      op: 'findMany',
      table: 'tbl_customer',
      limit: input.limit ?? 50,
    })) as { rows?: Record<string, unknown>[] };
    return { rows: (result?.rows ?? []).map((r) => rowFromDb(r)!).filter(Boolean) };
  },
});
