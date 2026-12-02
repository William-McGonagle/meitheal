import type { Digest } from '@meitheal/contracts';
import type { AppManifest } from '@meitheal/manifest';
import {
  applyPlanToSnapshot,
  approvePlan,
  planInstall,
  type ReleaseSnapshot,
} from '@meitheal/registry';

export const DIGEST_A =
  'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Digest;
export const DIGEST_B =
  'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as Digest;

/** Minimal valid AppManifest for persistence tests (no Zod / defineApp). */
export function sampleManifest(id = 'customer-notes', version = '1.0.0'): AppManifest {
  return {
    manifestVersion: 1,
    id,
    name: id,
    version,
    sdk: '^0.0.0',
    requires: [{ id: 'db' }, { id: 'auth' }],
    provides: {
      functions: [
        {
          id: `${id}.fn`,
          version: '1.0.0',
          inputSchema: { type: 'object', properties: {} },
          inputDigest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
          outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
          outputDigest: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
          errors: [],
          grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
          requires: [{ id: 'db' }],
        },
      ],
      events: [],
      interfaces: [],
      schemas: [],
      workflows: [],
    },
    dependencies: {
      apps: [],
      schemas: [],
      functions: [],
      events: [],
      interfaces: [],
    },
    grants: [{ resource: 'db/notes/table/tbl_note', operations: ['read'] }],
    configuration: [],
    entryPoints: { backend: 'src/index.ts', migrations: [] },
  };
}

export async function makeSnapshot(
  releaseId: string,
  manifest: AppManifest,
  artifactDigest: Digest,
  parent: ReleaseSnapshot | null = null,
): Promise<ReleaseSnapshot> {
  const { plan } = await planInstall({
    candidate: manifest,
    artifactDigest,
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
    artifactDigest,
    approvedGrants: [...manifest.grants],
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
  return applyPlanToSnapshot({
    releaseId,
    active: parent,
    approved,
    createdAt: '2026-06-01T12:00:00.000Z',
  });
}
