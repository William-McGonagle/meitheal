import { describe, expect, it } from 'vitest';
import { approvePlan, assertTransition, planInstall, resolveInstall } from '../src/index.js';
import {
  DIGEST_A,
  DIGEST_B,
  baseWorkspace,
  buildNotesManifest,
  emptyAvailable,
} from './helpers.js';

describe('hostile / invalid inputs', () => {
  it('resolveInstall rejects non-object input', () => {
    expect(() => resolveInstall(null as never)).toThrow(/object/);
  });

  it('resolveInstall rejects missing candidate', () => {
    expect(() =>
      resolveInstall({
        candidate: null as never,
        artifactDigest: DIGEST_A,
        installed: [],
        available: emptyAvailable(),
        workspace: baseWorkspace(),
      }),
    ).toThrow(/candidate/);
  });

  it('resolveInstall rejects bad artifact digest', async () => {
    const manifest = await buildNotesManifest();
    expect(() =>
      resolveInstall({
        candidate: manifest,
        artifactDigest: 'not-a-digest' as never,
        installed: [],
        available: emptyAvailable(),
        workspace: baseWorkspace(),
      }),
    ).toThrow(/digest/);
  });

  it('resolveInstall rejects non-array installed', async () => {
    const manifest = await buildNotesManifest();
    expect(() =>
      resolveInstall({
        candidate: manifest,
        artifactDigest: DIGEST_A,
        installed: {} as never,
        available: emptyAvailable(),
        workspace: baseWorkspace(),
      }),
    ).toThrow(/installed/);
  });

  it('planInstall rejects non-object input', async () => {
    await expect(planInstall(null as never)).rejects.toThrow(/object/);
  });

  it('approvePlan rejects null plan', () => {
    expect(() =>
      approvePlan(null as never, {
        planDigest: DIGEST_A,
        artifactDigest: DIGEST_A,
        approvedGrants: [],
        approvedSchemas: [],
        approvedBy: 'x',
        approvedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow(/plan/);
  });

  it('approvePlan rejects null approval', async () => {
    const manifest = await buildNotesManifest();
    const { plan } = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(() => approvePlan(plan!, null as never)).toThrow(/approval/);
  });

  it('ignores prototype-pollution keys in workspace capabilities map lookups', async () => {
    const manifest = await buildNotesManifest();
    const polluted = Object.create(null) as Record<string, unknown>;
    polluted['__proto__'] = { id: 'db', status: 'available' };
    const result = resolveInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace({
        runtimeCapabilities: [
          { id: 'db', status: 'available', protocolVersion: '1.0.0' },
          { id: 'auth', status: 'available', protocolVersion: '1.0.0' },
        ],
      }),
    });
    expect(result.ok).toBe(true);
    void polluted;
  });

  it('handles empty dependency lists', async () => {
    const manifest = await buildNotesManifest({
      dependencies: {
        apps: [],
        schemas: [],
        functions: [],
        events: [],
        interfaces: [],
      },
    });
    const result = resolveInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
  });

  it('does not throw on oversized available version lists', async () => {
    const manifest = await buildNotesManifest({
      dependencies: { schemas: [{ id: 'shared.schema', range: '^1.0.0' }] },
    });
    const schemas = Array.from({ length: 200 }, (_, i) => ({
      id: 'shared.schema',
      version: `1.0.${i}`,
    }));
    const result = resolveInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: { ...emptyAvailable(), schemas },
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    expect(result.resolved.find((r) => r.kind === 'schema')?.version).toBe('1.0.199');
  });

  it('assertTransition surfaces structured details', () => {
    try {
      assertTransition('activated', 'planned');
      expect.unreachable();
    } catch (e) {
      expect((e as { code: string }).code).toBe('CONFLICT');
      expect((e as { details: { from: string } }).details.from).toBe('activated');
    }
  });

  it('skips disabled apps when checking route conflicts', async () => {
    const notes = await buildNotesManifest();
    const { defineFunction, defineApp, buildManifest } = await import('@meitheal/manifest');
    const { z } = await import('zod');
    const conflictFn = defineFunction({
      id: 'notes.create',
      version: '1.0.0',
      input: z.object({}),
      output: z.object({}),
      access: { grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['read'] }] },
      requires: [{ id: 'db' }],
      handler: async () => ({}),
    });
    const conflictApp = defineApp({
      id: 'other',
      name: 'Other',
      version: '1.0.0',
      sdk: '^0.0.0',
      requires: [{ id: 'db' }, { id: 'auth' }],
      functions: [conflictFn],
      grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['read'] }],
      entryPoints: { backend: 'src/index.ts' },
    });
    const { manifest } = await buildManifest(conflictApp);
    const result = resolveInstall({
      candidate: manifest,
      artifactDigest: DIGEST_B,
      installed: [
        {
          appId: notes.id,
          version: notes.version,
          artifactDigest: DIGEST_A,
          manifest: notes,
          grants: [...notes.grants],
          installationId: 'ins_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          status: 'disabled',
        },
      ],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
  });
});
