import { defineApp } from '@meitheal/manifest';

/**
 * Independently installed follow-up workflow app (Phase 16.04).
 * workflows/invoice-followup.ts is discovered (ADR-0013); its WorkflowDefinition
 * is wrapped into a workflow ref so the runner can sync contracts/workflows/* on install.
 */
export const app = defineApp({
  id: 'followup-workflow',
  name: 'Invoice Follow-up',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'workflows' }, { id: 'log' }],
  dependencies: {
    events: [{ id: 'invoice.paid', range: '^1.0.0' }],
    functions: [
      { id: 'crm.customers.get', range: '^1.0.0' },
      { id: 'crm.notes.create', range: '^1.0.0' },
      { id: 'crm.notify-owner', range: '^1.0.0' },
    ],
  },
  grants: [
    { resource: 'function/crm.customers.get', operations: ['invoke'] },
    { resource: 'function/crm.notes.create', operations: ['invoke'] },
    { resource: 'function/crm.notify-owner', operations: ['invoke'] },
  ],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});

export default app;
