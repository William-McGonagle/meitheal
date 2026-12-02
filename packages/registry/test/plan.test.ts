import { describe, expect, it } from 'vitest';
import { approvePlan, planInstall, planUpgrade, planUninstall, planCleanup } from '../src/index.js';
import {
  DIGEST_A,
  DIGEST_B,
  asInstalled,
  availableFromManifests,
  baseWorkspace,
  buildNotesManifest,
  emptyAvailable,
  notesSchema,
  notesSchemaV2Breaking,
} from './helpers.js';
import { schemaDigest } from '@meitheal/schema';

describe('planInstall', () => {
  it('produces a deterministic digest for equal inputs', async () => {
    const manifest = await buildNotesManifest();
    const input = {
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [] as const,
      available: availableFromManifests([{ manifest, digest: DIGEST_A }]),
      workspace: baseWorkspace(),
    };
    const a = await planInstall(input);
    const b = await planInstall(input);
    expect(a.ok).toBe(true);
    expect(a.plan?.digest).toBe(b.plan?.digest);
    expect(a.plan?.grants.every((g) => g.needsApproval)).toBe(true);
  });

  it('lists required config keys without defaults and secret flags', async () => {
    const manifest = await buildNotesManifest();
    const result = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    expect(result.plan?.configuration).toEqual([
      { key: 'api_token', type: 'string', secret: true, required: true },
    ]);
  });

  it('marks supported and unsupported capabilities', async () => {
    const manifest = await buildNotesManifest({
      requires: [{ id: 'db' }, { id: 'auth' }, { id: 'files' }],
    });
    const result = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
    const files = result.diagnostics.some(
      (d) => d.code === 'CAPABILITY_UNAVAILABLE' && d.path.includes('files'),
    );
    expect(files).toBe(true);
  });

  it('blocks the plan on breaking schema changes', async () => {
    const v1 = notesSchema('1.0.0');
    const v2 = notesSchemaV2Breaking();
    const d1 = await schemaDigest(v1);
    const d2 = await schemaDigest(v2);
    const manifest = await buildNotesManifest({
      version: '2.0.0',
      schemas: [v2],
    });
    const result = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_B,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace({
        schemaCatalog: [
          {
            schemaId: 'notes.schema',
            version: '2.0.0',
            digest: d2,
            definition: v2,
            bindings: [
              {
                databaseAlias: 'notes',
                databaseId: 'db_notes',
                activeVersion: '1.0.0',
                activeDigest: d1,
                activeDefinition: v1,
              },
            ],
          },
        ],
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'BREAKING_SCHEMA')).toBe(true);
    expect(result.plan).toBeNull();
  });

  it('includes trust approval fields referencing artifact digest', async () => {
    const manifest = await buildNotesManifest();
    const result = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
      sourceDigest: DIGEST_B,
    });
    expect(result.plan?.trust.artifactDigest).toBe(DIGEST_A);
    expect(result.plan?.trust.sourceDigest).toBe(DIGEST_B);
    expect(result.plan?.trust.planDigest).toBe(result.plan?.digest);
  });
});

describe('planUpgrade — never auto-grants', () => {
  it('marks only NEW grants as needsApproval', async () => {
    const v1 = await buildNotesManifest({ version: '1.0.0' });
    const v2 = await buildNotesManifest({
      version: '1.1.0',
      grants: [
        { resource: 'db/notes/table/tbl_note', operations: ['create', 'read'] },
        { resource: 'db/notes/table/tbl_note', operations: ['delete'] },
      ],
    });
    const result = await planUpgrade({
      candidate: v2,
      artifactDigest: DIGEST_B,
      installed: [asInstalled(v1, DIGEST_A)],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    const needing = result.plan!.grants.filter((g) => g.needsApproval);
    expect(needing.some((g) => g.operations.includes('delete'))).toBe(true);
    expect(
      result
        .plan!.grants.filter((g) => !g.needsApproval)
        .some((g) => g.operations.includes('create')),
    ).toBe(true);
  });

  it('fails when the app is not installed', async () => {
    const manifest = await buildNotesManifest();
    const result = await planUpgrade({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
  });
});

describe('approvePlan', () => {
  it('accepts a matching approval', async () => {
    const manifest = await buildNotesManifest();
    const { plan } = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(plan).not.toBeNull();
    const approved = approvePlan(plan!, {
      planDigest: plan!.digest,
      artifactDigest: DIGEST_A,
      approvedGrants: [...manifest.grants],
      approvedSchemas: (plan?.schemaDeployments ?? [])
        .filter((d) => d.needsApproval && !d.blocked)
        .map((d) => ({
          schemaId: d.schemaId,
          toVersion: d.toVersion,
          databaseAlias: d.databaseAlias,
        })),
      approvedBy: 'usr_owner',
      approvedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(approved.plan.digest).toBe(plan!.digest);
  });

  it('rejects planDigest mismatch', async () => {
    const manifest = await buildNotesManifest();
    const { plan } = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(() =>
      approvePlan(plan!, {
        planDigest: DIGEST_B,
        artifactDigest: DIGEST_A,
        approvedGrants: [...manifest.grants],
        approvedSchemas: (plan?.schemaDeployments ?? [])
          .filter((d) => d.needsApproval && !d.blocked)
          .map((d) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        approvedBy: 'usr_owner',
        approvedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow(/planDigest/);
  });

  it('rejects artifactDigest mismatch', async () => {
    const manifest = await buildNotesManifest();
    const { plan } = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(() =>
      approvePlan(plan!, {
        planDigest: plan!.digest,
        artifactDigest: DIGEST_B,
        approvedGrants: [...manifest.grants],
        approvedSchemas: (plan?.schemaDeployments ?? [])
          .filter((d) => d.needsApproval && !d.blocked)
          .map((d) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        approvedBy: 'usr_owner',
        approvedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow(/artifactDigest/);
  });

  it('rejects incomplete grant approval', async () => {
    const manifest = await buildNotesManifest();
    const { plan } = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(() =>
      approvePlan(plan!, {
        planDigest: plan!.digest,
        artifactDigest: DIGEST_A,
        approvedGrants: [],
        approvedSchemas: (plan?.schemaDeployments ?? [])
          .filter((d) => d.needsApproval && !d.blocked)
          .map((d) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        approvedBy: 'usr_owner',
        approvedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow(/needApproval|grants/i);
  });

  it('requires schema approval independently of grant approval', async () => {
    const manifest = await buildNotesManifest();
    const { plan } = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(plan!.schemaDeployments.some((d) => d.needsApproval)).toBe(true);
    expect(() =>
      approvePlan(plan!, {
        planDigest: plan!.digest,
        artifactDigest: DIGEST_A,
        approvedGrants: [...manifest.grants],
        approvedSchemas: [],
        approvedBy: 'usr_owner',
        approvedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow(/schema/i);
  });

  it('rejects grants for resources not in the plan', async () => {
    const manifest = await buildNotesManifest();
    const { plan } = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    expect(() =>
      approvePlan(plan!, {
        planDigest: plan!.digest,
        artifactDigest: DIGEST_A,
        approvedGrants: [
          ...manifest.grants,
          { resource: 'db/other/table/tbl_x', operations: ['admin'] },
        ],
        approvedSchemas: (plan?.schemaDeployments ?? [])
          .filter((d) => d.needsApproval && !d.blocked)
          .map((d) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        approvedBy: 'usr_owner',
        approvedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow(/not present/);
  });
});

describe('planUninstall / planCleanup', () => {
  it('uninstall plan has no schema deletions', async () => {
    const manifest = await buildNotesManifest();
    const result = await planUninstall({
      appId: manifest.id,
      installed: [asInstalled(manifest, DIGEST_A)],
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(true);
    expect(result.plan?.kind).toBe('uninstall');
    expect(result.plan?.schemaDeployments).toEqual([]);
    expect(result.plan?.requiredMigrations).toEqual([]);
  });

  it('cleanup is a separate plan kind', async () => {
    const result = await planCleanup({
      appId: 'customer-notes',
      version: '1.0.0',
      artifactDigest: DIGEST_A,
      workspace: baseWorkspace(),
    });
    expect(result.plan?.kind).toBe('cleanup');
  });
});
