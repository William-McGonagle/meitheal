/**
 * Helpers for Phase 12 event/job tests — extends exec-helpers activate with event contracts.
 */

import { newId, type Digest } from '@meitheal/contracts';
import type { AppRegistry } from '@meitheal/adapter-sqlite';
import {
  applyPlanToSnapshot,
  approvePlan,
  planInstall,
  type ReleaseSnapshot,
} from '@meitheal/registry';
import type { AppManifest, ManifestGrantRequest } from '@meitheal/manifest';

export async function activateAppWithEvents(options: {
  reg: AppRegistry;
  manifest: AppManifest;
  artifactDigest: Digest;
  approvedGrants: readonly ManifestGrantRequest[];
  parent?: ReleaseSnapshot | null;
  priorManifests?: readonly AppManifest[];
  runtimeCapabilities?: readonly { id: string; status: 'available'; protocolVersion: string }[];
}): Promise<{ snapshot: ReleaseSnapshot; installationId: string }> {
  const { reg, manifest, artifactDigest, approvedGrants } = options;
  const parent = options.parent ?? null;
  const prior = options.priorManifests ?? [];

  await reg.publishVersion({
    appId: manifest.id,
    version: manifest.version,
    artifactDigest,
    manifest,
  });
  const { installationId } = reg.ensureInstallation({
    appId: manifest.id,
    version: manifest.version,
    status: 'active',
  });
  reg.applyApprovedGrants({
    installationId,
    grants: [...approvedGrants],
    createdBy: 'usr_test',
  });

  const installed = parent
    ? parent.apps.map((a) => {
        const m =
          prior.find((p) => p.id === a.appId && p.version === a.version) ??
          reg.getVersion(a.appId, a.version)?.manifest;
        if (!m) throw new Error(`missing manifest for ${a.appId}@${a.version}`);
        return {
          appId: a.appId,
          version: a.version,
          artifactDigest: a.artifactDigest,
          manifest: m,
          grants: a.grantsApproved,
          installationId: reg.ensureInstallation({
            appId: a.appId,
            version: a.version,
            status: 'active',
          }).installationId,
          status: a.status,
        };
      })
    : [];

  const allManifests = [...prior, manifest];
  const functionContracts = allManifests.flatMap((m) =>
    m.provides.functions.map((f) => ({
      id: f.id,
      version: f.version,
      digest: f.inputDigest,
      providerAppId: m.id,
      providerVersion: m.version,
    })),
  );
  const eventContracts = allManifests.flatMap((m) =>
    m.provides.events.map((e) => ({
      id: e.id,
      version: e.version,
      digest: e.payloadDigest,
      providerAppId: m.id,
      providerVersion: m.version,
    })),
  );

  const { plan, diagnostics } = await planInstall({
    candidate: manifest,
    artifactDigest,
    installed,
    available: {
      schemas: [],
      functions: functionContracts,
      events: eventContracts,
      interfaces: [],
      apps: [],
    },
    workspace: {
      runtimeCapabilities: options.runtimeCapabilities ?? [
        { id: 'db', status: 'available', protocolVersion: '1.0.0' },
        { id: 'auth', status: 'available', protocolVersion: '1.0.0' },
        { id: 'apps', status: 'available', protocolVersion: '1.0.0' },
        { id: 'config', status: 'available', protocolVersion: '1.0.0' },
        { id: 'log', status: 'available', protocolVersion: '1.0.0' },
        { id: 'events', status: 'available', protocolVersion: '1.0.0' },
      ],
      sdkVersion: '0.0.0',
      schemaCatalog: [],
    },
  });
  if (!plan) {
    throw new Error(`planInstall failed: ${diagnostics.map((d) => d.message).join('; ')}`);
  }
  const approved = approvePlan(plan, {
    planDigest: plan.digest,
    artifactDigest,
    approvedGrants: [...approvedGrants],
    approvedSchemas: plan.schemaDeployments
      .filter((d) => d.needsApproval && !d.blocked)
      .map((d) => ({
        schemaId: d.schemaId,
        toVersion: d.toVersion,
        databaseAlias: d.databaseAlias,
      })),
    approvedBy: 'usr_test',
    approvedAt: new Date().toISOString(),
  });
  const releaseId = newId('rel');
  const snapshot = await applyPlanToSnapshot({
    releaseId,
    active: parent,
    approved,
    createdAt: new Date().toISOString(),
  });
  reg.saveRelease(snapshot);
  const journal = reg.beginActivation({
    releaseId: snapshot.releaseId,
    fromReleaseId: parent?.releaseId ?? null,
    planDigest: snapshot.planDigest,
  });
  reg.transitionJournal(journal.id, 'migrating');
  reg.transitionJournal(journal.id, 'verified');
  reg.activateRelease(snapshot.releaseId, {
    expectedActiveReleaseId: parent?.releaseId ?? null,
  });
  return { snapshot, installationId };
}
