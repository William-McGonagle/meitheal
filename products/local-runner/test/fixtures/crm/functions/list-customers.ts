import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { rowFromDb } from './_shared.js';

export const listCustomers = defineFunction({
  id: 'crm.customers.list',
  version: '1.0.0',
  input: z.object({
    limit: z.number().int().min(1).max(100).optional(),
    q: z.string().max(200).optional(),
  }),
  output: z.object({
    rows: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        active: z.boolean(),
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
    const limit = input.limit ?? 50;
    const result = (await ctx.db('crm', 'crm.customers@1.0.0').execute({
      op: 'findMany',
      table: 'tbl_customer',
      limit,
    })) as { kind?: string; rows?: Record<string, unknown>[] };
    let rows = (result?.rows ?? []).map((r) => rowFromDb(r)!).filter(Boolean);
    const q = typeof input.q === 'string' ? input.q.trim().toLowerCase() : '';
    if (q.length > 0) {
      rows = rows.filter(
        (r) =>
          r.name.toLowerCase().includes(q) ||
          (r.email ?? '').toLowerCase().includes(q) ||
          r.id.toLowerCase().includes(q),
      );
    }
    return { rows };
  },
});
