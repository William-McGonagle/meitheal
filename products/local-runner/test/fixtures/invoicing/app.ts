import { defineApp } from '@meitheal/manifest';
/**
 * Invoicing (Phase 16.03) — finance.invoices on a separate SQLite DB.
 * schemas/, functions/, events/, slots/ discovered (ADR-0013).
 */
export const app = defineApp({
  id: 'invoicing',
  name: 'Invoicing',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }, { id: 'log' }, { id: 'events' }],
  dependencies: {
    schemas: [{ id: 'crm.customers', range: '^1.0.0' }],
    interfaces: [{ id: 'crm.customer.profile', range: '^1.0.0' }],
  },
  grants: [
    { resource: 'db/finance/table/tbl_invoice', operations: ['create', 'read', 'update'] },
    { resource: 'db/crm/table/tbl_customer', operations: ['read'] },
  ],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});

export default app;
