import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { newId } from './_shared.js';

export const createNote = defineFunction({
  id: 'crm.notes.create',
  version: '1.0.0',
  input: z.object({
    id: z.string().min(1).max(64).optional(),
    customerId: z.string().min(1).max(64),
    body: z.string().min(1).max(4000),
    authorId: z.string().min(1).max(128).optional(),
  }),
  output: z.object({
    id: z.string(),
    customerId: z.string(),
    body: z.string(),
    authorId: z.string(),
    createdAt: z.string(),
  }),
  access: {
    grants: [{ resource: 'db/crm/table/tbl_note', operations: ['create', 'read'] }],
  },
  requires: [{ id: 'db' }],
  handler: async (rawCtx, input) => {
    const ctx = rawCtx as FunctionCtx;
    const id = input.id ?? newId();
    const authorId = input.authorId ?? ctx.auth.requireUser().userId;
    const createdAt = new Date().toISOString();
    await ctx.db('crm', 'crm.notes@1.0.0').execute({
      op: 'create',
      table: 'tbl_note',
      data: {
        fld_id: { type: 'uuid', value: id },
        fld_customer: { type: 'uuid', value: input.customerId },
        fld_body: { type: 'text', value: input.body },
        fld_author: { type: 'text', value: authorId },
        fld_created: { type: 'text', value: createdAt },
      },
    });
    return {
      id,
      customerId: input.customerId,
      body: input.body,
      authorId,
      createdAt,
    };
  },
});
