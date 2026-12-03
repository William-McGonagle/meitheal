import { defineApp } from '@meitheal/manifest';

/**
 * Customer Notes (Phase 16.02) — consumes CRM contracts; slots discovered from slots/.
 * schemas/ + functions/ discovered (ADR-0013).
 */
export const app = defineApp({
  id: 'customer-notes',
  name: 'Customer Notes',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }, { id: 'log' }],
  dependencies: {
    schemas: [{ id: 'crm.customers', range: '^1.0.0' }],
    interfaces: [{ id: 'crm.customer.profile', range: '^1.0.0' }],
  },
  grants: [
    { resource: 'db/crm/table/tbl_note', operations: ['create', 'read'] },
    { resource: 'db/crm/table/tbl_customer', operations: ['read'] },
  ],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});

export default app;
