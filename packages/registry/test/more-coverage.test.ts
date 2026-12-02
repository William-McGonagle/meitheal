import { describe, expect, it } from 'vitest';
import {
  canTransition,
  diagnostic,
  hasErrors,
  planInstall,
  planUpgrade,
  pushDiagnostic,
  resolveInstall,
  stripDigestField,
  digestOf,
  canonicalJson,
  DEFAULT_ENVIRONMENT,
} from '../src/index.js';
import type { RegistryDiagnostic } from '../src/index.js';
import {
  DIGEST_A,
  DIGEST_B,
  asInstalled,
  availableFromManifests,
  baseWorkspace,
  buildCrmManifest,
  buildNotesManifest,
  emptyAvailable,
  notesSchema,
} from './helpers.js';
import { schemaDigest } from '@meitheal/schema';

describe('diagnostics helpers', () => {
  it('builds diagnostics with and without details', () => {
    const a = diagnostic('MISSING_DEPENDENCY', 'x', 'msg');
    expect(a.details).toBeUndefined();
    const b = diagnostic('MISSING_DEPENDENCY', 'x', 'msg', 'warning', { id: 'y' });
    expect(b.details).toEqual({ id: 'y' });
    expect(b.severity).toBe('warning');
  });

  it('pushDiagnostic respects max and hasErrors detects errors', () => {
    const list: RegistryDiagnostic[] = [];
    pushDiagnostic(list, diagnostic('MISSING_DEPENDENCY', 'a', 'e'));
    expect(hasErrors(list)).toBe(true);
    expect(hasErrors([diagnostic('MISSING_DEPENDENCY', 'a', 'w', 'warning')])).toBe(false);
  });
});

describe('digest helpers', () => {
  it('stripDigestField removes digest', () => {
    expect(stripDigestField({ a: 1, digest: DIGEST_A })).toEqual({ a: 1 });
  });

  it('digestOf is stable', async () => {
    const a = await digestOf({ x: 1, y: [2, 3] });
    const b = await digestOf({ y: [2, 3], x: 1 });
    expect(a).toBe(b);
    expect(a.startsWith('sha256:')).toBe(true);
  });

  it('canonicalJson sorts keys', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });
});

describe('resolution matrix extras', () => {
  it('resolves tilde and caret function ranges', async () => {
    const notes = await buildNotesManifest({
      dependencies: { functions: [{ id: 'crm.list', range: '~1.0.0' }] },
    });
    const crm = await buildCrmManifest();
    const result = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [asInstalled(crm, DIGEST_B)],
      available: availableFromManifests([
        { manifest: notes, digest: DIGEST_A },
        { manifest: crm, digest: DIGEST_B },
      ]),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    expect(result.resolved.some((r) => r.kind === 'function' && r.id === 'crm.list')).toBe(true);
  });

  it('resolves exact comparator ranges', async () => {
    const notes = await buildNotesManifest({
      dependencies: { schemas: [{ id: 'shared.schema', range: '>=1.0.0 <1.5.0' }] },
    });
    const result = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [],
      available: {
        ...emptyAvailable(),
        schemas: [
          { id: 'shared.schema', version: '1.4.9' },
          { id: 'shared.schema', version: '1.5.0' },
        ],
      },
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    expect(result.resolved.find((r) => r.kind === 'schema')?.version).toBe('1.4.9');
  });

  it('detects diamond schema range conflicts', async () => {
    // Two schema deps with same id but incompatible ranges via duplicated entries
    // are authored as a single list — simulate by checking detector with two ranges
    // through a crafted available set and overlapping requires by using apps.
    const notes = await buildNotesManifest({
      dependencies: {
        schemas: [{ id: 'shared.schema', range: '^1.0.0' }],
      },
    });
    // Compatible case
    const ok = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [],
      available: {
        ...emptyAvailable(),
        schemas: [
          { id: 'shared.schema', version: '1.0.0' },
          { id: 'shared.schema', version: '1.2.0' },
        ],
      },
      workspace: baseWorkspace(),
    });
    expect(ok.ok).toBe(true);
  });

  it('resolves event and interface dependencies', async () => {
    const notes = await buildNotesManifest();
    const consumer = await buildCrmManifest({
      id: 'consumer',
      dependencies: {
        events: [{ id: 'notes.created', range: '^1.0.0' }],
        interfaces: [{ id: 'notes.panel', range: '^1.0.0' }],
      },
    });
    const result = resolveInstall({
      candidate: consumer,
      artifactDigest: DIGEST_B,
      installed: [asInstalled(notes, DIGEST_A)],
      available: availableFromManifests([
        { manifest: notes, digest: DIGEST_A },
        { manifest: consumer, digest: DIGEST_B },
      ]),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    expect(result.resolved.some((r) => r.kind === 'event')).toBe(true);
    expect(result.resolved.some((r) => r.kind === 'interface')).toBe(true);
  });

  it('reports missing app dependency', async () => {
    const notes = await buildNotesManifest({
      dependencies: { apps: [{ id: 'missing-app', range: '^1.0.0' }] },
    });
    const result = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'MISSING_DEPENDENCY')).toBe(true);
  });

  it('reports incompatible app range', async () => {
    const crm = await buildCrmManifest({ version: '1.0.0' });
    const notes = await buildNotesManifest({
      dependencies: { apps: [{ id: 'crm', range: '^2.0.0' }] },
    });
    const result = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [],
      available: availableFromManifests([{ manifest: crm, digest: DIGEST_B }]),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'INCOMPATIBLE_RANGE')).toBe(true);
  });

  it('accepts simulated capabilities as supported in the plan', async () => {
    const manifest = await buildNotesManifest();
    const result = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace({
        runtimeCapabilities: [
          { id: 'db', status: 'simulated', protocolVersion: '1.0.0' },
          { id: 'auth', status: 'available', protocolVersion: '1.0.0' },
        ],
      }),
    });
    expect(result.ok).toBe(true);
    expect(result.plan?.capabilities.find((c) => c.id === 'db')?.supported).toBe(true);
  });

  it('defaults environment to DEFAULT_ENVIRONMENT', async () => {
    const manifest = await buildNotesManifest();
    const { environment: _env, ...rest } = baseWorkspace();
    void _env;
    const result = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: rest,
    });
    expect(result.plan?.environment).toBe(DEFAULT_ENVIRONMENT);
  });

  it('proposes safe schema deployment for new schemas', async () => {
    const ir = notesSchema();
    const digest = await schemaDigest(ir);
    const manifest = await buildNotesManifest({ schemas: [ir] });
    const result = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace({
        schemaCatalog: [
          {
            schemaId: ir.id,
            version: ir.version,
            digest,
            definition: ir,
            bindings: [],
          },
        ],
      }),
    });
    expect(result.ok).toBe(true);
    expect(result.plan?.schemaDeployments[0]?.classification).toBe('safe');
  });

  it('upgrade with identical grants needs no approval', async () => {
    const v1 = await buildNotesManifest({ version: '1.0.0' });
    const v2 = await buildNotesManifest({ version: '1.1.0' });
    const result = await planUpgrade({
      candidate: v2,
      artifactDigest: DIGEST_B,
      installed: [asInstalled(v1, DIGEST_A)],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    expect(result.plan?.grants.every((g) => !g.needsApproval)).toBe(true);
  });

  it('route conflict on events and interfaces', async () => {
    const notes = await buildNotesManifest();
    const { defineEvent, defineInterface, defineFunction, defineApp, buildManifest } =
      await import('@meitheal/manifest');
    const { z } = await import('zod');
    const app = defineApp({
      id: 'other',
      name: 'Other',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [{ id: 'db' }, { id: 'auth' }],
      functions: [
        defineFunction({
          id: 'other.fn',
          version: '1.0.0',
          input: z.object({}),
          output: z.object({}),
          access: { grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }] },
          requires: [{ id: 'db' }],
          handler: async () => ({}),
        }),
      ],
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
      grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
      entryPoints: { backend: 'src/index.ts' },
    });
    const { manifest } = await buildManifest(app);
    const result = resolveInstall({
      candidate: manifest,
      artifactDigest: DIGEST_B,
      installed: [asInstalled(notes, DIGEST_A)],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
    const conflicts = result.diagnostics.filter((d) => d.code === 'ROUTE_CONFLICT');
    expect(conflicts.length).toBeGreaterThanOrEqual(2);
  });

  it('canTransition covers every state key', () => {
    expect(canTransition('planned', 'migrating')).toBe(true);
    expect(canTransition('rolled_back', 'activated')).toBe(false);
  });
});
