import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { mapNote } from './_shared.js';

export const listNotes = defineFunction({
  id: 'crm.notes.list',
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
        body: z.string(),
        authorId: z.string(),
        createdAt: z.string(),
      }),
    ),
  }),
  access: {
    grants: [{ resource: 'db/crm/table/tbl_note', operations: ['read'] }],
  },
  requires: [{ id: 'db' }],
  handler: async (rawCtx, input) => {
    const ctx = rawCtx as FunctionCtx;
    const result = (await ctx.db('crm', 'crm.notes@1.0.0').execute({
      op: 'findMany',
      table: 'tbl_note',
      limit: input.limit ?? 50,
    })) as { rows?: Record<string, unknown>[] };
    const rows = (result?.rows ?? []).map(mapNote).filter((n) => n.customerId === input.customerId);
    return { rows };
  },
});
