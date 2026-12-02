import { defineApp } from '@meitheal/manifest';

/** CRM 2.0.0 — schemas/functions/interfaces/routes discovered (ADR-0013). */
export const app = defineApp({
  id: 'crm',
  name: 'CRM',
  version: '2.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }, { id: 'log' }],
  grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['create', 'read', 'update'] }],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});

export default app;
