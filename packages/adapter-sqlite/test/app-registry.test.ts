import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyPlanToSnapshot, approvePlan, planInstall } from '@meitheal/registry';
import {
  createAppRegistry,
  digestArtifactTree,
  loadArtifactPath,
  openControlDb,
  storeArtifactTree,
  type Clock,
} from '../src/index.js';
import { DIGEST_A, DIGEST_B, makeSnapshot, sampleManifest } from './app-registry-helpers.js';

let dir: string;
let db: DatabaseSync;
const clock: Clock = { now: () => new Date('2026-06-01T12:00:00.000Z') };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'appreg-'));
  db = openControlDb(join(dir, 'control.sqlite')).db;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('publishVersion', () => {
  it('publishes and lists versions', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    const pub = await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    expect(pub.artifactDigest).toBe(DIGEST_A);
    expect(pub.manifestDigest.startsWith('sha256:')).toBe(true);
    expect(reg.listVersions(manifest.id)).toHaveLength(1);
    expect(reg.getVersion(manifest.id, '1.0.0')?.artifactDigest).toBe(DIGEST_A);
  });

  it('is idempotent for the same digest', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    const a = await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const b = await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    expect(a.manifestDigest).toBe(b.manifestDigest);
  });

  it('CONFLICT when same id/version has a different digest', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    await expect(
      reg.publishVersion({
        appId: manifest.id,
        version: manifest.version,
        artifactDigest: DIGEST_B,
        manifest,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('blocks UPDATE/DELETE of published rows via triggers', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    expect(() => db.exec("UPDATE app_versions SET artifact_digest='sha256:cc'")).toThrowError(
      /immutable/,
    );
    expect(() => db.exec('DELETE FROM app_versions')).toThrowError(/immutable/);
  });

  it('rejects manifest id mismatch', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await expect(
      reg.publishVersion({
        appId: 'other-app',
        version: manifest.version,
        artifactDigest: DIGEST_A,
        manifest,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});

describe('artifacts store', () => {
  it('stores a tree atomically and records the index', () => {
    const src = join(dir, 'src-art');
    mkdirSync(src);
    writeFileSync(join(src, 'manifest.json'), '{"ok":true}');
    const digest = digestArtifactTree(src);
    const stored = storeArtifactTree({
      control: db,
      artifactsRoot: join(dir, 'artifacts'),
      sourceDir: src,
      expectedDigest: digest,
      clock,
    });
    expect(stored.digest).toBe(digest);
    expect(loadArtifactPath(join(dir, 'artifacts'), digest)).toBe(stored.absolutePath);
    const again = storeArtifactTree({
      control: db,
      artifactsRoot: join(dir, 'artifacts'),
      sourceDir: src,
      expectedDigest: digest,
      clock,
    });
    expect(again.digest).toBe(digest);
  });

  it('CONFLICT on digest mismatch', () => {
    const src = join(dir, 'src-art2');
    mkdirSync(src);
    writeFileSync(join(src, 'a.txt'), 'hello');
    expect(() =>
      storeArtifactTree({
        control: db,
        artifactsRoot: join(dir, 'artifacts'),
        sourceDir: src,
        expectedDigest: DIGEST_A,
        clock,
      }),
    ).toThrowError(/mismatch/);
  });
});

describe('releases and activation', () => {
  it('saves immutable releases and swaps the active pointer atomically', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const snap = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', manifest, DIGEST_A);
    reg.saveRelease(snap);
    expect(reg.getRelease(snap.releaseId)?.digest).toBe(snap.digest);
    reg.saveRelease(snap);

    const journal = reg.beginActivation({
      releaseId: snap.releaseId,
      fromReleaseId: null,
      planDigest: snap.planDigest,
    });
    reg.transitionJournal(journal.id, 'migrating');
    reg.transitionJournal(journal.id, 'verified');
    const active = reg.activateRelease(snap.releaseId, { expectedActiveReleaseId: null });
    expect(active.releaseId).toBe(snap.releaseId);
    expect(reg.getActiveRelease()?.releaseId).toBe(snap.releaseId);
  });

  it('refuses activateRelease when not verified', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const snap = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', manifest, DIGEST_A);
    reg.saveRelease(snap);
    reg.beginActivation({ releaseId: snap.releaseId, fromReleaseId: null });
    expect(() =>
      reg.activateRelease(snap.releaseId, { expectedActiveReleaseId: null }),
    ).toThrowError(/unverified/);
  });

  it('optimistic activation conflict leaves pointer unchanged', async () => {
    const reg = createAppRegistry(db, { clock });
    const m1 = sampleManifest('app-one', '1.0.0');
    const m2 = sampleManifest('app-two', '1.0.0');
    await reg.publishVersion({
      appId: m1.id,
      version: m1.version,
      artifactDigest: DIGEST_A,
      manifest: m1,
    });
    await reg.publishVersion({
      appId: m2.id,
      version: m2.version,
      artifactDigest: DIGEST_B,
      manifest: m2,
    });
    const r1 = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', m1, DIGEST_A);
    const r2 = await makeSnapshot('rel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', m2, DIGEST_B, r1);
    reg.saveRelease(r1);
    reg.saveRelease(r2);
    const j1 = reg.beginActivation({ releaseId: r1.releaseId, fromReleaseId: null });
    reg.transitionJournal(j1.id, 'migrating');
    reg.transitionJournal(j1.id, 'verified');
    reg.activateRelease(r1.releaseId, { expectedActiveReleaseId: null });

    const j2 = reg.beginActivation({
      releaseId: r2.releaseId,
      fromReleaseId: r1.releaseId,
    });
    reg.transitionJournal(j2.id, 'migrating');
    reg.transitionJournal(j2.id, 'verified');
    expect(() => reg.activateRelease(r2.releaseId, { expectedActiveReleaseId: null })).toThrowError(
      /optimistic/,
    );
    expect(reg.getActiveRelease()?.releaseId).toBe(r1.releaseId);
  });

  it('injected failure during pointer swap rolls back (pointer unchanged)', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const snap = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', manifest, DIGEST_A);
    reg.saveRelease(snap);
    const journal = reg.beginActivation({ releaseId: snap.releaseId, fromReleaseId: null });
    reg.transitionJournal(journal.id, 'migrating');
    reg.transitionJournal(journal.id, 'verified');
    reg.activateRelease(snap.releaseId, { expectedActiveReleaseId: null });
    const m2 = sampleManifest('other-app', '1.0.0');
    await reg.publishVersion({
      appId: m2.id,
      version: m2.version,
      artifactDigest: DIGEST_B,
      manifest: m2,
    });
    const snap2 = await makeSnapshot('rel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', m2, DIGEST_B, snap);
    reg.saveRelease(snap2);
    const j2 = reg.beginActivation({
      releaseId: snap2.releaseId,
      fromReleaseId: snap.releaseId,
    });
    reg.transitionJournal(j2.id, 'migrating');
    reg.transitionJournal(j2.id, 'verified');
    expect(() =>
      reg.activateRelease(snap2.releaseId, {
        expectedActiveReleaseId: 'rel_ffffffffffffffffffffffffffffffff',
      }),
    ).toThrowError(/optimistic/);
    expect(reg.getActiveRelease()?.releaseId).toBe(snap.releaseId);
  });

  it('persists across reopen', async () => {
    const path = join(dir, 'control.sqlite');
    const manifest = sampleManifest();
    {
      const reg = createAppRegistry(db, { clock });
      await reg.publishVersion({
        appId: manifest.id,
        version: manifest.version,
        artifactDigest: DIGEST_A,
        manifest,
      });
      const snap = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', manifest, DIGEST_A);
      reg.saveRelease(snap);
      const j = reg.beginActivation({ releaseId: snap.releaseId, fromReleaseId: null });
      reg.transitionJournal(j.id, 'migrating');
      reg.transitionJournal(j.id, 'verified');
      reg.activateRelease(snap.releaseId, { expectedActiveReleaseId: null });
    }
    db.close();
    db = openControlDb(path).db;
    const reg2 = createAppRegistry(db, { clock });
    expect(reg2.getActiveRelease()?.releaseId).toBe('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(reg2.getVersion(manifest.id, '1.0.0')?.artifactDigest).toBe(DIGEST_A);
  });
});

describe('rollback and pinning', () => {
  it('rolls back when compatible and refuses when not', async () => {
    const reg = createAppRegistry(db, { clock });
    const m1 = sampleManifest('notes', '1.0.0');
    const m2 = sampleManifest('notes', '1.1.0');
    await reg.publishVersion({
      appId: m1.id,
      version: m1.version,
      artifactDigest: DIGEST_A,
      manifest: m1,
    });
    await reg.publishVersion({
      appId: m2.id,
      version: m2.version,
      artifactDigest: DIGEST_B,
      manifest: m2,
    });
    const r1Base = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', m1, DIGEST_A);
    const r1 = {
      ...r1Base,
      apps: r1Base.apps.map((a) => ({
        ...a,
        schemaDeployments: [
          {
            schemaId: 'notes.schema',
            version: '1.0.0',
            digest: DIGEST_A,
            databaseAlias: 'notes',
            databaseId: 'db_notes',
          },
        ],
      })),
    };
    const { plan } = await planInstall({
      candidate: m2,
      artifactDigest: DIGEST_B,
      installed: [],
      available: { schemas: [], functions: [], events: [], interfaces: [], apps: [] },
      workspace: {
        runtimeCapabilities: [
          { id: 'db', status: 'available', protocolVersion: '1.0.0' },
          { id: 'auth', status: 'available', protocolVersion: '1.0.0' },
        ],
        sdkVersion: '0.0.0',
        schemaCatalog: [],
      },
    });
    const approved = approvePlan(plan!, {
      planDigest: plan!.digest,
      artifactDigest: DIGEST_B,
      approvedGrants: [...m2.grants],
      approvedSchemas: (plan?.schemaDeployments ?? [])
        .filter((d) => d.needsApproval && !d.blocked)
        .map((d) => ({
          schemaId: d.schemaId,
          toVersion: d.toVersion,
          databaseAlias: d.databaseAlias,
        })),
      approvedBy: 'usr_owner',
      approvedAt: '2026-06-01T12:00:00.000Z',
    });
    const r2 = await applyPlanToSnapshot({
      releaseId: 'rel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      active: r1,
      approved,
      createdAt: '2026-06-01T13:00:00.000Z',
    });
    reg.saveRelease(r1);
    reg.saveRelease(r2);
    const j1 = reg.beginActivation({ releaseId: r1.releaseId, fromReleaseId: null });
    reg.transitionJournal(j1.id, 'migrating');
    reg.transitionJournal(j1.id, 'verified');
    reg.activateRelease(r1.releaseId, { expectedActiveReleaseId: null });
    const j2 = reg.beginActivation({
      releaseId: r2.releaseId,
      fromReleaseId: r1.releaseId,
    });
    reg.transitionJournal(j2.id, 'migrating');
    reg.transitionJournal(j2.id, 'verified');
    reg.activateRelease(r2.releaseId, { expectedActiveReleaseId: r1.releaseId });

    expect(() =>
      reg.rollbackToRelease(r1.releaseId, {
        expectedActiveReleaseId: r2.releaseId,
        schemaState: {
          deployments: [
            {
              schemaId: 'notes.schema',
              version: '2.0.0',
              digest: DIGEST_B,
              databaseAlias: 'notes',
              satisfiesPrior: false,
            },
          ],
        },
      }),
    ).toThrowError(/refused|incompatible/i);

    const rolled = reg.rollbackToRelease(r1.releaseId, {
      expectedActiveReleaseId: r2.releaseId,
      schemaState: {
        deployments: [
          {
            schemaId: 'notes.schema',
            version: '1.0.0',
            digest: DIGEST_A,
            databaseAlias: 'notes',
            satisfiesPrior: true,
          },
        ],
      },
    });
    expect(rolled.apps[0]?.schemaDeployments[0]?.schemaId).toBe('notes.schema');
    expect(reg.getActiveRelease()?.releaseId).toBe(r1.releaseId);
  });

  it('pins block retirement and unpin decrements', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const snap = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', manifest, DIGEST_A);
    reg.saveRelease(snap);
    const j = reg.beginActivation({ releaseId: snap.releaseId, fromReleaseId: null });
    reg.transitionJournal(j.id, 'migrating');
    reg.transitionJournal(j.id, 'verified');
    reg.activateRelease(snap.releaseId, { expectedActiveReleaseId: null });

    reg.pinInvocation(snap.releaseId);
    expect(reg.getPinCount(snap.releaseId)).toBe(1);
    reg.pinInvocation(snap.releaseId);
    expect(reg.getPinCount(snap.releaseId)).toBe(2);
    reg.unpinInvocation(snap.releaseId);
    expect(reg.getPinCount(snap.releaseId)).toBe(1);

    const m2 = sampleManifest('other', '1.0.0');
    await reg.publishVersion({
      appId: m2.id,
      version: m2.version,
      artifactDigest: DIGEST_B,
      manifest: m2,
    });
    const snap2 = await makeSnapshot('rel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', m2, DIGEST_B, snap);
    reg.saveRelease(snap2);
    const j2 = reg.beginActivation({
      releaseId: snap2.releaseId,
      fromReleaseId: snap.releaseId,
    });
    reg.transitionJournal(j2.id, 'migrating');
    reg.transitionJournal(j2.id, 'verified');
    // Cannot supersede a release that still has in-flight pins.
    expect(() =>
      reg.activateRelease(snap2.releaseId, { expectedActiveReleaseId: snap.releaseId }),
    ).toThrowError(/in-flight pins/);

    reg.unpinInvocation(snap.releaseId);
    expect(reg.getPinCount(snap.releaseId)).toBe(0);
    reg.activateRelease(snap2.releaseId, { expectedActiveReleaseId: snap.releaseId });
    expect(reg.getActiveRelease()?.releaseId).toBe(snap2.releaseId);

    // Pin the new active release; rollback must refuse.
    reg.pinInvocation(snap2.releaseId);
    expect(() =>
      reg.rollbackToRelease(snap.releaseId, {
        expectedActiveReleaseId: snap2.releaseId,
        schemaState: { deployments: [] },
      }),
    ).toThrowError(/in-flight pins/);
    reg.unpinInvocation(snap2.releaseId);
  });
});

describe('grants, disable, recover', () => {
  it('applies installation grants and live revocation check', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const { installationId } = reg.ensureInstallation({
      appId: manifest.id,
      version: manifest.version,
    });
    reg.applyApprovedGrants({
      installationId,
      grants: [...manifest.grants],
      createdBy: 'usr_owner',
    });
    const live = reg.listLiveInstallationGrants(installationId);
    expect(live.length).toBeGreaterThan(0);
    expect(reg.isGrantLive(live[0]!.id)).toBe(true);
    reg.revokeInstallationGrants(installationId);
    expect(reg.listLiveInstallationGrants(installationId)).toHaveLength(0);
    expect(reg.isGrantLive(live[0]!.id)).toBe(false);
  });

  it('disableInstallation revokes grants', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const { installationId } = reg.ensureInstallation({
      appId: manifest.id,
      version: manifest.version,
    });
    reg.applyApprovedGrants({
      installationId,
      grants: [...manifest.grants],
      createdBy: 'usr_owner',
    });
    reg.disableInstallation(installationId);
    expect(reg.listLiveInstallationGrants(installationId)).toHaveLength(0);
  });

  it('recoverActivations rolls forward verified journals', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const snap = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', manifest, DIGEST_A);
    reg.saveRelease(snap);
    const j = reg.beginActivation({ releaseId: snap.releaseId, fromReleaseId: null });
    reg.transitionJournal(j.id, 'migrating');
    reg.transitionJournal(j.id, 'verified');
    const result = reg.recoverActivations();
    expect(result.rolledForward).toContain(j.id);
    expect(reg.getActiveRelease()?.releaseId).toBe(snap.releaseId);
  });

  it('recoverActivations rolls back interrupted migrating journals', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const snap = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', manifest, DIGEST_A);
    reg.saveRelease(snap);
    const j = reg.beginActivation({ releaseId: snap.releaseId, fromReleaseId: null });
    reg.transitionJournal(j.id, 'migrating');
    const result = reg.recoverActivations();
    expect(result.rolledBack).toContain(j.id);
    expect(reg.getActiveRelease()).toBeUndefined();
  });

  it('saveRelease CONFLICT on digest mismatch', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const snap = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', manifest, DIGEST_A);
    reg.saveRelease(snap);
    expect(() => reg.saveRelease({ ...snap, digest: DIGEST_B })).toThrowError(/different digest/);
  });

  it('illegal journal transitions throw', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const snap = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', manifest, DIGEST_A);
    reg.saveRelease(snap);
    const j = reg.beginActivation({ releaseId: snap.releaseId, fromReleaseId: null });
    expect(() => reg.transitionJournal(j.id, 'activated')).toThrowError(/illegal/);
  });

  it('unpin without pins conflicts', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const snap = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', manifest, DIGEST_A);
    reg.saveRelease(snap);
    expect(() => reg.unpinInvocation(snap.releaseId)).toThrowError(/no in-flight/);
  });

  it('ensureInstallation is idempotent for live install', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const a = reg.ensureInstallation({ appId: manifest.id, version: '1.0.0' });
    const b = reg.ensureInstallation({ appId: manifest.id, version: '1.0.0' });
    expect(a.installationId).toBe(b.installationId);
  });

  it('getArtifactRecord returns undefined for unknown digests', async () => {
    const { getArtifactRecord } = await import('../src/artifacts.js');
    expect(getArtifactRecord(db, DIGEST_A)).toBeUndefined();
  });

  it('pin unknown release is NOT_FOUND', async () => {
    const reg = createAppRegistry(db, { clock });
    expect(() => reg.pinInvocation('rel_ffffffffffffffffffffffffffffffff')).toThrowError(
      /Unknown release/,
    );
  });

  it('unknown journal transition is NOT_FOUND', () => {
    const reg = createAppRegistry(db, { clock });
    expect(() => reg.transitionJournal('missing', 'migrating')).toThrowError(/Unknown/);
  });

  it('migration 0004 creates registry tables', () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => (r as { name: string }).name);
    for (const t of ['artifacts', 'release_pointer', 'activation_journal', 'release_pins']) {
      expect(tables).toContain(t);
    }
  });

  it('getActiveRelease falls back to legacy active_release', async () => {
    const reg = createAppRegistry(db, { clock });
    const manifest = sampleManifest();
    await reg.publishVersion({
      appId: manifest.id,
      version: manifest.version,
      artifactDigest: DIGEST_A,
      manifest,
    });
    const snap = await makeSnapshot('rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', manifest, DIGEST_A);
    reg.saveRelease(snap);
    db.prepare(`INSERT INTO active_release (singleton, release_id) VALUES (1, ?)`).run(
      snap.releaseId,
    );
    expect(reg.getActiveRelease()?.releaseId).toBe(snap.releaseId);
  });

  it('listVersions returns empty for unknown apps', () => {
    const reg = createAppRegistry(db, { clock });
    expect(reg.listVersions('no-such-app')).toEqual([]);
    expect(reg.getVersion('no-such-app', '1.0.0')).toBeUndefined();
  });

  it('recoverActivations is a noop when journal is empty', () => {
    const reg = createAppRegistry(db, { clock });
    expect(reg.recoverActivations()).toEqual({ rolledForward: [], rolledBack: [] });
  });

  it('digestArtifactTree rejects non-directories', () => {
    const file = join(dir, 'not-a-dir.txt');
    writeFileSync(file, 'x');
    expect(() => digestArtifactTree(file)).toThrowError(/directory/);
  });
});
