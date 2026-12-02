import { defineSchema, table, t, canonicalizeSchema, type SchemaIR } from '@meitheal/schema';
import { z } from 'zod';
import {
  defineApp,
  defineEvent,
  defineFunction,
  defineInterface,
  defineWorkflowRef,
  type AppDefinition,
  type FunctionDefinition,
} from '../src/index.js';

export function sampleSchema() {
  return defineSchema({
    id: 'notes.schema',
    version: '1.0.0',
    tables: {
      notes: table('notes', {
        id: 'tbl_note',
        primaryKey: ['fld_id'],
        fields: {
          id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
          content: t.text({ id: 'fld_content' }),
          balance: t.decimal({ id: 'fld_balance', precision: 19, scale: 4 }).default('0'),
          big: t.bigint({ id: 'fld_big' }).nullable(),
          active: t.boolean({ id: 'fld_active' }).default(true),
        },
      }),
    },
  });
}

export function sampleSchemaIR(): SchemaIR {
  return canonicalizeSchema(sampleSchema());
}

export function sampleFunction(
  overrides: Partial<{
    id: string;
    requires: FunctionDefinition['requires'];
    grants: FunctionDefinition['access']['grants'];
  }> = {},
): FunctionDefinition {
  return defineFunction({
    id: overrides.id ?? 'notes.create',
    version: '1.0.0',
    input: z.object({ content: z.string().min(1).max(500) }),
    output: z.object({ id: z.string() }),
    access: {
      grants: overrides.grants ?? [{ resource: 'db/notes/table/tbl_note', operations: ['create'] }],
    },
    requires: overrides.requires ?? [{ id: 'db' }],
    handler: async (_ctx, input) => ({ id: `note-${input.content.slice(0, 8)}` }),
  });
}

export function sampleApp(overrides: Partial<Parameters<typeof defineApp>[0]> = {}): AppDefinition {
  const fn = sampleFunction();
  return defineApp({
    id: 'customer-notes',
    name: 'Customer Notes',
    version: '1.0.0',
    sdk: '^0.0.0',
    requires: [{ id: 'db' }, { id: 'auth' }],
    schemas: [sampleSchema()],
    functions: [fn],
    events: [
      defineEvent({
        id: 'notes.created',
        version: '1.0.0',
        payload: z.object({ noteId: z.string() }),
      }),
    ],
    interfaces: [
      defineInterface({
        id: 'notes.panel',
        version: '1.0.0',
        kind: 'surface-slot',
        surfaceSlots: ['sidebar'],
      }),
    ],
    workflows: [
      defineWorkflowRef({
        id: 'notes.followup',
        version: '1.0.0',
        triggers: [{ kind: 'event', eventContractId: 'notes.created', versionRange: '^1.0.0' }],
      }),
    ],
    grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create', 'read'] }],
    configuration: [
      { key: 'max_notes', type: 'number', required: false, secret: false, default: 100 },
      { key: 'api_token', type: 'string', required: true, secret: true },
    ],
    entryPoints: {
      backend: 'src/index.ts',
      ui: 'src/ui.ts',
      migrations: ['001_init.js'],
    },
    ...overrides,
  });
}
