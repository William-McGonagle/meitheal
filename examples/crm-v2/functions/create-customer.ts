import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { newId } from './_shared.js';

export const createCustomer = defineFunction({
  id: 'crm.customers.create',
  version: '2.0.0',
  input: z.object({
    id: z.string().min(1).max(64).optional(),
    companyName: z.string().min(1).max(200),
    status: z.enum(['active', 'inactive', 'suspended']).optional(),
    industry: z.string().max(100).nullable().optional(),
    ownerId: z.string().min(1).max(128),
    email: z.string().email().nullable().optional(),
  }),
  output: z.object({
    id: z.string(),
    companyName: z.string(),
    status: z.enum(['active', 'inactive', 'suspended']),
    industry: z.string().nullable(),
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
    const status = input.status ?? 'active';
    const industry = input.industry ?? null;
    const email = input.email ?? null;
    await ctx.db('crm', 'crm.customers@2.0.0').execute({
      op: 'create',
      table: 'tbl_customer',
      data: {
        fld_id: { type: 'uuid', value: id },
        fld_name: { type: 'text', value: input.companyName },
        fld_status: { type: 'text', value: status },
        fld_industry: industry === null ? { type: 'null' } : { type: 'text', value: industry },
        fld_owner: { type: 'text', value: input.ownerId },
        fld_email: email === null ? { type: 'null' } : { type: 'text', value: email },
      },
    });
    return { id, companyName: input.companyName, status, industry, ownerId: input.ownerId, email };
  },
});
