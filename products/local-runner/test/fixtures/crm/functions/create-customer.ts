import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { newId } from './_shared.js';

export const createCustomer = defineFunction({
  id: 'crm.customers.create',
  version: '1.0.0',
  input: z.object({
    id: z.string().min(1).max(64).optional(),
    name: z.string().min(1).max(200),
    active: z.boolean().optional(),
    ownerId: z.string().min(1).max(128),
    email: z.string().email().nullable().optional(),
  }),
  output: z.object({
    id: z.string(),
    name: z.string(),
    active: z.boolean(),
    ownerId: z.string(),
    email: z.string().nullable(),
  }),
  access: {
    grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['create', 'read'] }],
  },
  requires: [{ id: 'db' }],
  handler: async (rawCtx, input) => {
    const ctx = rawCtx as FunctionCtx;
    const id = input.id ?? newId();
    const active = input.active ?? true;
    const email = input.email ?? null;
    await ctx.db('crm', 'crm.customers@1.0.0').execute({
      op: 'create',
      table: 'tbl_customer',
      data: {
        fld_id: { type: 'uuid', value: id },
        fld_name: { type: 'text', value: input.name },
        fld_active: { type: 'boolean', value: active },
        fld_owner: { type: 'text', value: input.ownerId },
        fld_email: email === null ? { type: 'null' } : { type: 'text', value: email },
      },
    });
    return { id, name: input.name, active, ownerId: input.ownerId, email };
  },
});
