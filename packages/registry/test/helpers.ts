import { defineSchema, table, t, canonicalizeSchema, type SchemaIR } from '@meitheal/schema';
import { z } from 'zod';
import {
  buildManifest,
  defineApp,
  defineEvent,
  defineFunction,
  defineInterface,
  type AppManifest,
} from '@meitheal/manifest';
import type { Digest } from '@meitheal/contracts';
import type { AvailableContracts, InstalledApp, WorkspaceContext } from '../src/index.js';

export const DIGEST_A =
  'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Digest;
export const DIGEST_B =
  'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as Digest;
export const DIGEST_C =
  'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' as Digest;

export function emptyAvailable(): AvailableContracts {
  return { schemas: [], functions: [], events: [], interfaces: [], apps: [] };
}

export function baseWorkspace(overrides: Partial<WorkspaceContext> = {}): WorkspaceContext {
  return {
    runtimeCapabilities: [
      { id: 'db', status: 'available', protocolVersion: '1.0.0' },
      { id: 'auth', status: 'available', protocolVersion: '1.0.0' },
      { id: 'config', status: 'available', protocolVersion: '1.0.0' },
      { id: 'log', status: 'available', protocolVersion: '1.0.0' },
    ],
    sdkVersion: '0.0.0',
    schemaCatalog: [],
    environment: 'env_local',
    ...overrides,
  };
}

export function notesSchema(version = '1.0.0'): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'notes.schema',
      version,
      tables: {
        notes: table('notes', {
          id: 'tbl_note',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
            content: t.text({ id: 'fld_content' }),
          },
        }),
      },
    }),
  );
}

export function notesSchemaV2Breaking(): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'notes.schema',
      version: '2.0.0',
      tables: {
        notes: table('notes', {
          id: 'tbl_note',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
            // removing content without nullable replacement is breaking
            title: t.text({ id: 'fld_title' }),
          },
        }),
      },
    }),
  );
}

export async function buildNotesManifest(
  overrides: Partial<Parameters<typeof defineApp>[0]> = {},
): Promise<AppManifest> {
  const fn = defineFunction({
    id: overrides.functions?.[0] ? (overrides.functions[0] as { id: string }).id : 'notes.create',
    version: '1.0.0',
    input: z.object({ content: z.string() }),
    output: z.object({ id: z.string() }),
    access: {
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create'] }],
    },
    requires: [{ id: 'db' }],
    handler: async () => ({ id: 'n1' }),
  });
  const app = defineApp({
    id: 'customer-notes',
    name: 'Customer Notes',
    version: '1.0.0',
    sdk: '^0.0.0',
    requires: [{ id: 'db' }, { id: 'auth' }],
    schemas: [notesSchema()],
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
    grants: [{ resource: 'db/notes/table/tbl_note', operations: ['create', 'read'] }],
    configuration: [
      { key: 'max_notes', type: 'number', required: false, secret: false, default: 100 },
      { key: 'api_token', type: 'string', required: true, secret: true },
    ],
    entryPoints: { backend: 'src/index.ts', migrations: ['001_init.js'] },
    ...overrides,
  });
  const { manifest, diagnostics } = await buildManifest(app);
  if (diagnostics.some((d) => d.severity === 'error')) {
    throw new Error(diagnostics.map((d) => d.message).join('; '));
  }
  return manifest;
}

export async function buildCrmManifest(
  overrides: Partial<Parameters<typeof defineApp>[0]> = {},
): Promise<AppManifest> {
  const fn = defineFunction({
    id: 'crm.list',
    version: '1.0.0',
    input: z.object({}),
    output: z.object({ ids: z.array(z.string()) }),
    access: { grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['read'] }] },
    requires: [{ id: 'db' }],
    handler: async () => ({ ids: [] }),
  });
  const app = defineApp({
    id: 'crm',
    name: 'CRM',
    version: '1.0.0',
    sdk: '^0.0.0',
    requires: [{ id: 'db' }, { id: 'auth' }],
    functions: [fn],
    grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['read'] }],
    entryPoints: { backend: 'src/index.ts' },
    ...overrides,
  });
  const { manifest, diagnostics } = await buildManifest(app);
  if (diagnostics.some((d) => d.severity === 'error')) {
    throw new Error(diagnostics.map((d) => d.message).join('; '));
  }
  return manifest;
}

export function asInstalled(
  manifest: AppManifest,
  artifactDigest: Digest,
  installationId = 'ins_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
): InstalledApp {
  return {
    appId: manifest.id,
    version: manifest.version,
    artifactDigest,
    manifest,
    grants: [...manifest.grants],
    installationId,
    status: 'active',
  };
}

export function availableFromManifests(
  manifests: readonly { manifest: AppManifest; digest: Digest }[],
): AvailableContracts {
  const schemas: AvailableContracts['schemas'][number][] = [];
  const functions: AvailableContracts['functions'][number][] = [];
  const events: AvailableContracts['events'][number][] = [];
  const interfaces: AvailableContracts['interfaces'][number][] = [];
  const apps: AvailableContracts['apps'][number][] = [];
  for (const { manifest, digest } of manifests) {
    apps.push({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: digest,
      manifest,
    });
    for (const s of manifest.provides.schemas) {
      schemas.push({
        id: s.id,
        version: s.version,
        digest: s.digest,
        providerAppId: manifest.id,
        providerVersion: manifest.version,
      });
    }
    for (const f of manifest.provides.functions) {
      functions.push({
        id: f.id,
        version: f.version,
        providerAppId: manifest.id,
        providerVersion: manifest.version,
      });
    }
    for (const e of manifest.provides.events) {
      events.push({
        id: e.id,
        version: e.version,
        providerAppId: manifest.id,
        providerVersion: manifest.version,
      });
    }
    for (const i of manifest.provides.interfaces) {
      interfaces.push({
        id: i.id,
        version: i.version,
        providerAppId: manifest.id,
        providerVersion: manifest.version,
      });
    }
  }
  return { schemas, functions, events, interfaces, apps };
}
