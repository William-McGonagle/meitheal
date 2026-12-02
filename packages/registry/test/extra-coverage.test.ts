import { describe, expect, it } from 'vitest';
import {
  applyPlanToSnapshot,
  approvePlan,
  assertTransition,
  canTransition,
  isTerminalActivation,
  planCleanup,
  planInstall,
  planUninstall,
  planUpgrade,
  recoveryAction,
  resolveInstall,
  transitionActivation,
  type ActivationJournalEntry,
} from '../src/index.js';
import {
  DIGEST_A,
  DIGEST_B,
  asInstalled,
  baseWorkspace,
  buildNotesManifest,
  emptyAvailable,
} from './helpers.js';

describe('extra coverage matrix', () => {
  it('resolves optional missing app dependency as warning only when optional', async () => {
    const notes = await buildNotesManifest({
      dependencies: { apps: [{ id: 'ghost', range: '^1.0.0', optional: true }] },
    });
    const result = resolveInstall({
      candidate: notes,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    // optional app deps that are missing are reported during walk only when !optional
    expect(result.ok).toBe(true);
  });

  it('planUninstall fails when not installed', async () => {
    const result = await planUninstall({
      appId: 'nope',
      installed: [],
      workspace: baseWorkspace(),
    });
    expect(result.ok).toBe(false);
  });

  it('planCleanup digest is stable', async () => {
    const a = await planCleanup({
      appId: 'x',
      version: '1.0.0',
      artifactDigest: DIGEST_A,
      workspace: baseWorkspace(),
    });
    const b = await planCleanup({
      appId: 'x',
      version: '1.0.0',
      artifactDigest: DIGEST_A,
      workspace: baseWorkspace(),
    });
    expect(a.plan?.digest).toBe(b.plan?.digest);
  });

  it('approvePlan after upgrade with empty new grants succeeds', async () => {
    const v1 = await buildNotesManifest({ version: '1.0.0' });
    const v2 = await buildNotesManifest({ version: '1.1.0' });
    const { plan } = await planUpgrade({
      candidate: v2,
      artifactDigest: DIGEST_B,
      installed: [asInstalled(v1, DIGEST_A)],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    const approved = approvePlan(plan!, {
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
      approvedBy: 'usr',
      approvedAt: '2026-01-01T00:00:00.000Z',
    });
    const snap = await applyPlanToSnapshot({
      releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: null,
      approved,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(snap.apps[0]?.version).toBe('1.1.0');
  });

  it('applyPlanToSnapshot cleanup leaves apps unchanged', async () => {
    const manifest = await buildNotesManifest();
    const { plan: installPlan } = await planInstall({
      candidate: manifest,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace(),
    });
    const installed = await applyPlanToSnapshot({
      releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: null,
      approved: approvePlan(installPlan!, {
        planDigest: installPlan!.digest,
        artifactDigest: DIGEST_A,
        approvedGrants: [...manifest.grants],
        approvedSchemas: (installPlan?.schemaDeployments ?? [])
          .filter((d) => d.needsApproval && !d.blocked)
          .map((d) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        approvedBy: 'usr',
        approvedAt: '2026-01-01T00:00:00.000Z',
      }),
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const { plan: clean } = await planCleanup({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      workspace: baseWorkspace(),
    });
    const after = await applyPlanToSnapshot({
      releaseId: 'rel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      active: installed,
      approved: approvePlan(clean!, {
        planDigest: clean!.digest,
        artifactDigest: DIGEST_A,
        approvedGrants: [],
        approvedSchemas: (clean?.schemaDeployments ?? [])
          .filter((d) => d.needsApproval && !d.blocked)
          .map((d) => ({
            schemaId: d.schemaId,
            toVersion: d.toVersion,
            databaseAlias: d.databaseAlias,
          })),
        approvedBy: 'usr',
        approvedAt: '2026-01-01T00:00:00.000Z',
      }),
      createdAt: '2026-01-01T01:00:00.000Z',
    });
    expect(after.apps).toHaveLength(1);
  });

  it('capability missing protocol version fails', async () => {
    const m = await buildNotesManifest({
      requires: [{ id: 'db', minProtocol: '1.0.0' }, { id: 'auth' }],
    });
    const result = resolveInstall({
      candidate: m,
      artifactDigest: DIGEST_A,
      installed: [],
      available: emptyAvailable(),
      workspace: baseWorkspace({
        runtimeCapabilities: [
          { id: 'db', status: 'available' },
          { id: 'auth', status: 'available', protocolVersion: '1.0.0' },
        ],
      }),
    });
    expect(result.ok).toBe(false);
  });

  it('transitionActivation updates timestamps', () => {
    const e: ActivationJournalEntry = {
      id: 'a',
      releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      fromReleaseId: null,
      environment: 'env_local',
      state: 'planned',
      planDigest: null,
      detail: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const next = transitionActivation(e, 'failed', '2026-01-01T00:00:01.000Z', null);
    expect(next.updatedAt).toBe('2026-01-01T00:00:01.000Z');
    expect(next.detail).toBeNull();
  });

  it('isTerminalActivation false for mid states', () => {
    expect(isTerminalActivation('migrating')).toBe(false);
    expect(isTerminalActivation('verified')).toBe(false);
  });

  it('recoveryAction exhaustive', () => {
    expect(recoveryAction('planned')).toBe('roll_back');
    expect(recoveryAction('verified')).toBe('roll_forward');
  });

  it('canTransition self is false', () => {
    expect(canTransition('planned', 'planned')).toBe(false);
    expect(() => assertTransition('planned', 'planned')).toThrow();
  });
});
