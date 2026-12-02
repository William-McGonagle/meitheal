import { defineApp } from '@meitheal/manifest';

/**
 * Reference CRM application (Phase 16.01).
 * schemas/, functions/, interfaces/, and routes/ are discovered (ADR-0013).
 * Explicit grants cover the data plane; invoke/read grants are derived.
 */
export const app = defineApp({
  id: 'crm',
  name: 'CRM',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }, { id: 'log' }],
  grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['create', 'read', 'update'] }],
  entryPoints: {
    backend: 'backend.ts',
    migrations: [],
  },
});

export default app;
