import { describe, expect, it } from 'vitest';
import {
  applyPlanToSnapshot,
  approvePlan,
  diffReleases,
  isRollbackCompatible,
  planInstall,
  planUninstall,
  planUpgrade,
  releaseSnapshotDigest,
} from '../src/index.js';
import {
  DIGEST_A,
  DIGEST_B,
  asInstalled,
  emptyAvailable,
  baseWorkspace,
  buildNotesManifest,
  buildCrmManifest,
} from './helpers.js';

async function approvedInstall(digest = DIGEST_A) {
  const manifest = await buildNotesManifest();
  const { plan } = await planInstall({
    candidate: manifest,
    artifactDigest: digest,
    installed: [],
    available: emptyAvailable(),
    workspace: baseWorkspace(),
  });
  const approved = approvePlan(plan!, {
    planDigest: plan!.digest,
    artifactDigest: digest,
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
  return { manifest, approved };
}

describe('release snapshots', () => {
  it('computes a deterministic digest', async () => {
    const { approved } = await approvedInstall();
    const a = await applyPlanToSnapshot({
      releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: null,
      approved,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const b = await applyPlanToSnapshot({
      releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: null,
      approved,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(a.digest).toBe(b.digest);
    expect(await releaseSnapshotDigest(a)).toBe(a.digest);
  });

  it('installs two independent apps without clobbering', async () => {
    const notes = await approvedInstall(DIGEST_A);
    const r1 = await applyPlanToSnapshot({
      releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: null,
      approved: notes.approved,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const crmManifest = await buildCrmManifest();
    const { plan } = await planInstall({
      candidate: crmManifest,
      artifactDigest: DIGEST_B,
      installed: [asInstalled(notes.manifest, DIGEST_A)],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    const crmApproved = approvePlan(plan!, {
      planDigest: plan!.digest,
      artifactDigest: DIGEST_B,
      approvedGrants: [...crmManifest.grants],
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
    const r2 = await applyPlanToSnapshot({
      releaseId: 'rel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      active: r1,
      approved: crmApproved,
      createdAt: '2026-01-01T01:00:00.000Z',
    });
    expect(r2.apps.map((a) => a.appId).sort()).toEqual(['crm', 'customer-notes']);
    expect(r2.parentReleaseId).toBe(r1.releaseId);
  });

  it('upgrade replaces one app version and keeps the other', async () => {
    const notes = await approvedInstall(DIGEST_A);
    const r1 = await applyPlanToSnapshot({
      releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: null,
      approved: notes.approved,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const crmManifest = await buildCrmManifest();
    const { plan: crmPlan } = await planInstall({
      candidate: crmManifest,
      artifactDigest: DIGEST_B,
      installed: [asInstalled(notes.manifest, DIGEST_A)],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    const r2 = await applyPlanToSnapshot({
      releaseId: 'rel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      active: r1,
      approved: approvePlan(crmPlan!, {
        planDigest: crmPlan!.digest,
        artifactDigest: DIGEST_B,
        approvedGrants: [...crmManifest.grants],
        approvedSchemas: (crmPlan?.schemaDeployments ?? [])
          .filter((d) => d.needsApproval && !d.blocked)
          .map((d) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        approvedBy: 'usr_owner',
        approvedAt: '2026-01-01T00:00:00.000Z',
      }),
      createdAt: '2026-01-01T01:00:00.000Z',
    });
    const notesV2 = await buildNotesManifest({ version: '1.1.0' });
    const { plan: up } = await planUpgrade({
      candidate: notesV2,
      artifactDigest: DIGEST_A,
      installed: [asInstalled(notes.manifest, DIGEST_A), asInstalled(crmManifest, DIGEST_B)],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    const r3 = await applyPlanToSnapshot({
      releaseId: 'rel_cccccccccccccccccccccccccccccccc',
      active: r2,
      approved: approvePlan(up!, {
        planDigest: up!.digest,
        artifactDigest: DIGEST_A,
        approvedGrants: [],
        approvedSchemas: (up?.schemaDeployments ?? [])
          .filter((d) => d.needsApproval && !d.blocked)
          .map((d) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        approvedBy: 'usr_owner',
        approvedAt: '2026-01-01T02:00:00.000Z',
      }),
      createdAt: '2026-01-01T02:00:00.000Z',
    });
    expect(r3.apps.find((a) => a.appId === 'customer-notes')?.version).toBe('1.1.0');
    expect(r3.apps.find((a) => a.appId === 'crm')?.version).toBe('1.0.0');
  });

  it('uninstall removes the app pin but does not propose schema deletion', async () => {
    const notes = await approvedInstall();
    const r1 = await applyPlanToSnapshot({
      releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: null,
      approved: notes.approved,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const { plan } = await planUninstall({
      appId: 'customer-notes',
      installed: [asInstalled(notes.manifest, DIGEST_A)],
      workspace: baseWorkspace(),
    });
    const r2 = await applyPlanToSnapshot({
      releaseId: 'rel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      active: r1,
      approved: approvePlan(plan!, {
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
      createdAt: '2026-01-01T01:00:00.000Z',
    });
    expect(r2.apps).toEqual([]);
  });

  it('diffReleases classifies added/removed/upgraded/unchanged', async () => {
    const notes = await approvedInstall();
    const r1 = await applyPlanToSnapshot({
      releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: null,
      approved: notes.approved,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const crmManifest = await buildCrmManifest();
    const { plan } = await planInstall({
      candidate: crmManifest,
      artifactDigest: DIGEST_B,
      installed: [asInstalled(notes.manifest, DIGEST_A)],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    const r2 = await applyPlanToSnapshot({
      releaseId: 'rel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      active: r1,
      approved: approvePlan(plan!, {
        planDigest: plan!.digest,
        artifactDigest: DIGEST_B,
        approvedGrants: [...crmManifest.grants],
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
      createdAt: '2026-01-01T01:00:00.000Z',
    });
    const diff = diffReleases(r1, r2);
    expect(diff.added.map((a) => a.appId)).toEqual(['crm']);
    expect(diff.unchanged.map((a) => a.appId)).toEqual(['customer-notes']);
    expect(diff.removed).toEqual([]);
  });
});

describe('isRollbackCompatible', () => {
  it('allows rollback when prior schema pins remain satisfied', async () => {
    const notes = await approvedInstall();
    const r1 = await applyPlanToSnapshot({
      releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: null,
      approved: notes.approved,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const notesV2 = await buildNotesManifest({ version: '1.1.0' });
    const { plan } = await planUpgrade({
      candidate: notesV2,
      artifactDigest: DIGEST_B,
      installed: [asInstalled(notes.manifest, DIGEST_A)],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    const r2 = await applyPlanToSnapshot({
      releaseId: 'rel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      active: r1,
      approved: approvePlan(plan!, {
        planDigest: plan!.digest,
        artifactDigest: DIGEST_B,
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
      createdAt: '2026-01-01T01:00:00.000Z',
    });
    const ok = isRollbackCompatible(r2, r1, {
      deployments: r1.apps.flatMap((a) =>
        a.schemaDeployments.map((s) => ({
          schemaId: s.schemaId,
          version: s.version,
          digest: s.digest,
          databaseAlias: s.databaseAlias,
          satisfiesPrior: true,
        })),
      ),
    });
    expect(ok.ok).toBe(true);
  });

  it('refuses rollback when schema state cannot satisfy prior pins', async () => {
    const notes = await approvedInstall();
    const r1 = await applyPlanToSnapshot({
      releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: null,
      approved: notes.approved,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const notesV2 = await buildNotesManifest({ version: '1.1.0' });
    const { plan } = await planUpgrade({
      candidate: notesV2,
      artifactDigest: DIGEST_B,
      installed: [asInstalled(notes.manifest, DIGEST_A)],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    const r2 = await applyPlanToSnapshot({
      releaseId: 'rel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      active: r1,
      approved: approvePlan(plan!, {
        planDigest: plan!.digest,
        artifactDigest: DIGEST_B,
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
      createdAt: '2026-01-01T01:00:00.000Z',
    });
    const bad = isRollbackCompatible(r2, r1, {
      deployments: [
        {
          schemaId: 'notes.schema',
          version: '2.0.0',
          digest: DIGEST_B,
          databaseAlias: 'notes',
          satisfiesPrior: false,
        },
      ],
    });
    expect(bad.ok).toBe(false);
    expect(bad.reasons.length).toBeGreaterThan(0);
  });

  it('refuses rolling back to the same release', async () => {
    const notes = await approvedInstall();
    const r1 = await applyPlanToSnapshot({
      releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: null,
      approved: notes.approved,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(isRollbackCompatible(r1, r1, { deployments: [] }).ok).toBe(false);
  });
});
