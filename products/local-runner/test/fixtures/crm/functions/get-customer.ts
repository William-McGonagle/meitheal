import { z } from 'zod';
import { defineFunction } from '@meitheal/manifest';
import type { FunctionCtx } from '@meitheal/sdk';
import { rowFromDb } from './_shared.js';

export const getCustomer = defineFunction({
  id: 'crm.customers.get',
  version: '1.0.0',
  input: z.object({ id: z.string.min(1).max(64) }),
  output: z.object({
    id: z.string,
    name: z.string,
    active: z.boolean,
    ownerId: z.string,
    email: z.string.nullable,
  }),
  access: {
    grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['read'] }],
  },
  requires: [{ id: 'db' }],
  handler: async (rawCtx, input) => {
    const ctx = rawCtx as FunctionCtx;
    // When the caller has any crm-* app RBAC assignment, enforce resource scope
    // (`crm-reader` / `crm-editor` or `…:customer:<id>`). Callers with no crm app
    // roles continue to rely on platform grants alone (demo/e2e personas).
    const hasCrmAppRole = ctx.auth.appRoles.some(
      (r) =>
        r === 'crm-reader' ||
        r.startsWith('crm-reader:') ||
        r === 'crm-editor' ||
        r.startsWith('crm-editor:'),
    );
    if (
      hasCrmAppRole &&
      !ctx.auth.hasRole('crm-reader', 'customer', input.id) &&
      !ctx.auth.hasRole('crm-editor', 'customer', input.id)
    ) {
      await ctx.audit.write({
        action: 'crm.customer.read',
        resource: `customer:${input.id}`,
        outcome: 'denied',
      });
      throw new Error(`Customer not found: ${input.id}`);
    }
    const result = (await ctx.db('crm', 'crm.customers@1.0.0').execute({
      op: 'findById',
      table: 'tbl_customer',
      id: { type: 'uuid', value: input.id },
    })) as { kind?: string; row?: Record<string, unknown> } | null;
    const row = rowFromDb(result?.kind === 'row' ? result.row : null);
    if (!row) throw new Error(`Customer not found: ${input.id}`);
    await ctx.audit.write({
      action: 'crm.customer.read',
      resource: `customer:${input.id}`,
      outcome: 'success',
    });
    return row;
  },
});
