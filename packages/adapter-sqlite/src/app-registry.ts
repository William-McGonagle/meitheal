import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, newId, type Digest, type ReleaseId } from '@meitheal/contracts';
import {
  appManifestSchema,
  manifestDigest,
  type AppManifest,
  type ManifestGrantRequest,
} from '@meitheal/manifest';
import {
  DEFAULT_ENVIRONMENT,
  assertTransition,
  canTransition,
  isRollbackCompatible,
  recoveryAction,
  type ActivationJournalEntry,
  type ActivationState,
  type ReleaseSnapshot,
  type SchemaStateForRollback,
} from '@meitheal/registry';
import { transaction } from './driver.js';
import { createGrant, listGrants, revokeGrant } from './grants.js';
import type { Clock } from './identity.js';

const systemClock: Clock = { now: () => new Date() };
const iso = (d: Date): string => d.toISOString();

export interface IdFactory {
  releaseId(): ReleaseId;
  activationId(): string;
  installationId(): string;
  principalId(): string;
}

const defaultIds: IdFactory = {
  releaseId: () => newId('rel'),
  activationId: () => `act_${randomBytes(12).toString('hex')}`,
  installationId: () => newId('ins'),
  principalId: () => `prn_${randomBytes(12).toString('hex')}`,
};

export interface PublishedAppVersion {
  readonly appId: string;
  readonly version: string;
  readonly artifactDigest: Digest;
  readonly manifestDigest: Digest;
  readonly manifest: AppManifest;
  readonly createdAt: string;
}

export interface AppRegistry {
  publishVersion(input: {
    readonly appId: string;
    readonly version: string;
    readonly artifactDigest: Digest;
    readonly manifest: AppManifest;
  }): Promise<PublishedAppVersion>;
  listVersions(appId: string): PublishedAppVersion[];
  getVersion(appId: string, version: string): PublishedAppVersion | undefined;
  saveRelease(snapshot: ReleaseSnapshot): void;
  getRelease(releaseId: string): ReleaseSnapshot | undefined;
  getActiveRelease(environment?: string): ReleaseSnapshot | undefined;
  beginActivation(input: {
    readonly releaseId: string;
    readonly fromReleaseId: string | null;
    readonly environment?: string;
    readonly planDigest?: Digest | null;
  }): ActivationJournalEntry;
  transitionJournal(
    journalId: string,
    to: ActivationState,
    detail?: Record<string, unknown> | null,
  ): ActivationJournalEntry;
  activateRelease(
    releaseId: string,
    options: { readonly expectedActiveReleaseId: string | null; readonly environment?: string },
  ): ReleaseSnapshot;
  rollbackToRelease(
    targetReleaseId: string,
    options: {
      readonly expectedActiveReleaseId: string;
      readonly environment?: string;
      readonly schemaState: SchemaStateForRollback;
    },
  ): ReleaseSnapshot;
  pinInvocation(releaseId: string): void;
  unpinInvocation(releaseId: string): void;
  getPinCount(releaseId: string): number;
  /** Live revocation check: consults current grants, not the pinned snapshot. */
  isGrantLive(grantId: string): boolean;
  listLiveInstallationGrants(installationId: string): ReturnType<typeof listGrants>;
  applyApprovedGrants(input: {
    readonly installationId: string;
    readonly grants: readonly ManifestGrantRequest[];
    readonly createdBy: string;
  }): void;
  revokeInstallationGrants(installationId: string): void;
  ensureInstallation(input: {
    readonly appId: string;
    readonly version: string;
    readonly status?: 'active' | 'disabled' | 'uninstalled';
  }): { installationId: string; principalId: string };
  disableInstallation(installationId: string): void;
  recoverActivations(environment?: string): {
    readonly rolledForward: string[];
    readonly rolledBack: string[];
  };
}

function parseManifest(json: string): AppManifest {
  const raw: unknown = JSON.parse(json);
  const parsed = appManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PlatformError('INTERNAL', 'Stored app manifest failed validation', {
      details: { issues: parsed.error.issues.length },
    });
  }
  return parsed.data as AppManifest;
}

function rowToVersion(row: {
  app_id: string;
  version: string;
  artifact_digest: string;
  manifest_digest: string | null;
  manifest_json: string;
  created_at: string;
}): PublishedAppVersion {
  const manifest = parseManifest(row.manifest_json);
  return {
    appId: row.app_id,
    version: row.version,
    artifactDigest: row.artifact_digest as Digest,
    manifestDigest: (row.manifest_digest ?? '') as Digest,
    manifest,
    createdAt: row.created_at,
  };
}

function parseSnapshot(json: string): ReleaseSnapshot {
  return JSON.parse(json) as ReleaseSnapshot;
}

function journalFromRow(row: {
  id: string;
  release_id: string;
  from_release_id: string | null;
  environment_id: string;
  state: string;
  plan_digest: string | null;
  detail_json: string | null;
  created_at: string;
  updated_at: string;
}): ActivationJournalEntry {
  return {
    id: row.id,
    releaseId: row.release_id,
    fromReleaseId: row.from_release_id,
    environment: row.environment_id,
    state: row.state as ActivationState,
    planDigest: row.plan_digest as Digest | null,
    detail:
      row.detail_json === null
        ? null
        : (JSON.parse(row.detail_json) as ActivationJournalEntry['detail']),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Control-DB backed app/version/release registry (Phase 08.01 / 08.04).
 */
export function createAppRegistry(
  control: DatabaseSync,
  options: { readonly clock?: Clock; readonly ids?: IdFactory } = {},
): AppRegistry {
  const clock = options.clock ?? systemClock;
  const ids = options.ids ?? defaultIds;

  const api: AppRegistry = {
    async publishVersion(input) {
      if (
        typeof input.appId !== 'string' ||
        typeof input.version !== 'string' ||
        typeof input.artifactDigest !== 'string'
      ) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          'publishVersion requires appId/version/digest',
        );
      }
      const parsed = appManifestSchema.safeParse(input.manifest);
      if (!parsed.success) {
        throw new PlatformError('VALIDATION_FAILED', 'invalid app manifest');
      }
      const manifest = parsed.data as unknown as AppManifest;
      if (manifest.id !== input.appId || manifest.version !== input.version) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          'manifest id/version must match publishVersion arguments',
        );
      }
      const mDigest = await manifestDigest(manifest);
      const existing = control
        .prepare(
          `SELECT app_id, version, artifact_digest, manifest_digest, manifest_json, created_at
           FROM app_versions WHERE app_id = ? AND version = ?`,
        )
        .get(input.appId, input.version) as
        | {
            app_id: string;
            version: string;
            artifact_digest: string;
            manifest_digest: string | null;
            manifest_json: string;
            created_at: string;
          }
        | undefined;
      if (existing) {
        if (
          existing.artifact_digest !== input.artifactDigest ||
          (existing.manifest_digest !== null && existing.manifest_digest !== mDigest)
        ) {
          throw new PlatformError(
            'CONFLICT',
            `app ${input.appId}@${input.version} already published with a different digest`,
            {
              details: {
                existingArtifact: existing.artifact_digest,
                existingManifest: existing.manifest_digest,
              },
            },
          );
        }
        return rowToVersion({ ...existing, manifest_digest: existing.manifest_digest ?? mDigest });
      }
      const createdAt = iso(clock.now());
      control
        .prepare(
          `INSERT INTO app_versions
             (app_id, version, artifact_digest, manifest_json, created_at, manifest_digest)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.appId,
          input.version,
          input.artifactDigest,
          JSON.stringify(manifest),
          createdAt,
          mDigest,
        );
      return {
        appId: input.appId,
        version: input.version,
        artifactDigest: input.artifactDigest,
        manifestDigest: mDigest,
        manifest,
        createdAt,
      };
    },

    listVersions(appId) {
      const rows = control
        .prepare(
          `SELECT app_id, version, artifact_digest, manifest_digest, manifest_json, created_at
           FROM app_versions WHERE app_id = ? ORDER BY version`,
        )
        .all(appId) as Array<{
        app_id: string;
        version: string;
        artifact_digest: string;
        manifest_digest: string | null;
        manifest_json: string;
        created_at: string;
      }>;
      return rows.map(rowToVersion);
    },

    getVersion(appId, version) {
      const row = control
        .prepare(
          `SELECT app_id, version, artifact_digest, manifest_digest, manifest_json, created_at
           FROM app_versions WHERE app_id = ? AND version = ?`,
        )
        .get(appId, version) as
        | {
            app_id: string;
            version: string;
            artifact_digest: string;
            manifest_digest: string | null;
            manifest_json: string;
            created_at: string;
          }
        | undefined;
      return row ? rowToVersion(row) : undefined;
    },

    saveRelease(snapshot) {
      if (snapshot.releaseId.length === 0) {
        throw new PlatformError('VALIDATION_FAILED', 'releaseId required');
      }
      const existing = control
        .prepare(`SELECT snapshot_digest FROM releases WHERE id = ?`)
        .get(snapshot.releaseId) as { snapshot_digest: string } | undefined;
      if (existing) {
        if (existing.snapshot_digest !== snapshot.digest) {
          throw new PlatformError(
            'CONFLICT',
            `release ${snapshot.releaseId} already saved with a different digest`,
          );
        }
        return;
      }
      const createdAt = snapshot.createdAt || iso(clock.now());
      control
        .prepare(
          `INSERT INTO releases
             (id, previous_release_id, snapshot_json, snapshot_digest, state, created_at, activated_at)
           VALUES (?, ?, ?, ?, 'prepared', ?, NULL)`,
        )
        .run(
          snapshot.releaseId,
          snapshot.parentReleaseId,
          JSON.stringify(snapshot),
          snapshot.digest,
          createdAt,
        );
    },

    getRelease(releaseId) {
      const row = control
        .prepare(`SELECT snapshot_json FROM releases WHERE id = ?`)
        .get(releaseId) as { snapshot_json: string } | undefined;
      return row ? parseSnapshot(row.snapshot_json) : undefined;
    },

    getActiveRelease(environment = DEFAULT_ENVIRONMENT) {
      const ptr = control
        .prepare(`SELECT release_id FROM release_pointer WHERE environment_id = ?`)
        .get(environment) as { release_id: string } | undefined;
      if (ptr) return api.getRelease(ptr.release_id);
      // Fallback to legacy singleton pointer
      const legacy = control
        .prepare(`SELECT release_id FROM active_release WHERE singleton = 1`)
        .get() as { release_id: string } | undefined;
      return legacy ? api.getRelease(legacy.release_id) : undefined;
    },

    beginActivation(input) {
      const environment = input.environment ?? DEFAULT_ENVIRONMENT;
      const id = ids.activationId();
      const at = iso(clock.now());
      control
        .prepare(
          `INSERT INTO activation_journal
             (id, release_id, from_release_id, environment_id, state, plan_digest, detail_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'planned', ?, NULL, ?, ?)`,
        )
        .run(
          id,
          input.releaseId,
          input.fromReleaseId,
          environment,
          input.planDigest ?? null,
          at,
          at,
        );
      return journalFromRow({
        id,
        release_id: input.releaseId,
        from_release_id: input.fromReleaseId,
        environment_id: environment,
        state: 'planned',
        plan_digest: input.planDigest ?? null,
        detail_json: null,
        created_at: at,
        updated_at: at,
      });
    },

    transitionJournal(journalId, to, detail) {
      const row = control
        .prepare(`SELECT * FROM activation_journal WHERE id = ?`)
        .get(journalId) as
        | {
            id: string;
            release_id: string;
            from_release_id: string | null;
            environment_id: string;
            state: string;
            plan_digest: string | null;
            detail_json: string | null;
            created_at: string;
            updated_at: string;
          }
        | undefined;
      if (!row) throw new PlatformError('NOT_FOUND', 'Unknown activation journal entry');
      assertTransition(row.state as ActivationState, to);
      const at = iso(clock.now());
      const detailJson =
        detail === undefined ? row.detail_json : detail === null ? null : JSON.stringify(detail);
      control
        .prepare(
          `UPDATE activation_journal SET state = ?, detail_json = ?, updated_at = ? WHERE id = ?`,
        )
        .run(to, detailJson, at, journalId);
      return journalFromRow({ ...row, state: to, detail_json: detailJson, updated_at: at });
    },

    activateRelease(releaseId, options) {
      const environment = options.environment ?? DEFAULT_ENVIRONMENT;
      return transaction(control, () => {
        // Must have a verified journal for this release (or we refuse).
        const journal = control
          .prepare(
            `SELECT * FROM activation_journal
             WHERE release_id = ? AND environment_id = ? AND state = 'verified'
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(releaseId, environment) as
          | {
              id: string;
              state: string;
            }
          | undefined;
        if (!journal) {
          throw new PlatformError(
            'CONFLICT',
            'activateRelease refuses unverified release (no verified journal entry)',
          );
        }

        const release = control
          .prepare(`SELECT id, snapshot_json, state FROM releases WHERE id = ?`)
          .get(releaseId) as { id: string; snapshot_json: string; state: string } | undefined;
        if (!release) throw new PlatformError('NOT_FOUND', 'Unknown release');

        const current = control
          .prepare(`SELECT release_id FROM release_pointer WHERE environment_id = ?`)
          .get(environment) as { release_id: string } | undefined;
        const currentId = current?.release_id ?? null;
        if (currentId !== options.expectedActiveReleaseId) {
          throw new PlatformError('CONFLICT', 'optimistic activation conflict', {
            details: {
              expected: options.expectedActiveReleaseId,
              actual: currentId,
            },
          });
        }
        if (currentId !== null && api.getPinCount(currentId) > 0) {
          throw new PlatformError('CONFLICT', 'cannot retire release with in-flight pins', {
            details: { releaseId: currentId, pins: api.getPinCount(currentId) },
          });
        }

        const at = iso(clock.now());
        if (currentId !== null) {
          control
            .prepare(`UPDATE releases SET state = 'superseded' WHERE id = ? AND state = 'active'`)
            .run(currentId);
        }
        control
          .prepare(`UPDATE releases SET state = 'active', activated_at = ? WHERE id = ?`)
          .run(at, releaseId);

        control
          .prepare(
            `INSERT INTO release_pointer (environment_id, release_id, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(environment_id) DO UPDATE SET
               release_id = excluded.release_id,
               updated_at = excluded.updated_at`,
          )
          .run(environment, releaseId, at);

        // Keep legacy singleton in sync for the default environment.
        if (environment === DEFAULT_ENVIRONMENT) {
          control
            .prepare(
              `INSERT INTO active_release (singleton, release_id) VALUES (1, ?)
               ON CONFLICT(singleton) DO UPDATE SET release_id = excluded.release_id`,
            )
            .run(releaseId);
        }

        control
          .prepare(`UPDATE activation_journal SET state = 'activated', updated_at = ? WHERE id = ?`)
          .run(at, journal.id);

        return parseSnapshot(release.snapshot_json);
      });
    },

    rollbackToRelease(targetReleaseId, options) {
      const environment = options.environment ?? DEFAULT_ENVIRONMENT;
      return transaction(control, () => {
        const current = control
          .prepare(`SELECT release_id FROM release_pointer WHERE environment_id = ?`)
          .get(environment) as { release_id: string } | undefined;
        if (current?.release_id !== options.expectedActiveReleaseId) {
          throw new PlatformError('CONFLICT', 'optimistic rollback conflict', {
            details: {
              expected: options.expectedActiveReleaseId,
              actual: current?.release_id ?? null,
            },
          });
        }
        const fromSnap = api.getRelease(options.expectedActiveReleaseId);
        const toSnap = api.getRelease(targetReleaseId);
        if (!fromSnap || !toSnap) {
          throw new PlatformError('NOT_FOUND', 'Unknown release for rollback');
        }
        const pins = api.getPinCount(options.expectedActiveReleaseId);
        if (pins > 0) {
          throw new PlatformError('CONFLICT', 'cannot retire release with in-flight pins', {
            details: { releaseId: options.expectedActiveReleaseId, pins },
          });
        }
        const compat = isRollbackCompatible(fromSnap, toSnap, options.schemaState);
        if (!compat.ok) {
          throw new PlatformError('CONFLICT', 'rollback refused: incompatible schema state', {
            details: { reasons: compat.reasons },
          });
        }
        const at = iso(clock.now());
        // Journal the rollback
        const journalId = ids.activationId();
        control
          .prepare(
            `INSERT INTO activation_journal
               (id, release_id, from_release_id, environment_id, state, plan_digest, detail_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'rolled_back', NULL, ?, ?, ?)`,
          )
          .run(
            journalId,
            targetReleaseId,
            options.expectedActiveReleaseId,
            environment,
            JSON.stringify({ reasons: compat.reasons }),
            at,
            at,
          );
        control
          .prepare(`UPDATE releases SET state = 'superseded' WHERE id = ?`)
          .run(options.expectedActiveReleaseId);
        control
          .prepare(`UPDATE releases SET state = 'active', activated_at = ? WHERE id = ?`)
          .run(at, targetReleaseId);
        control
          .prepare(
            `INSERT INTO release_pointer (environment_id, release_id, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(environment_id) DO UPDATE SET
               release_id = excluded.release_id,
               updated_at = excluded.updated_at`,
          )
          .run(environment, targetReleaseId, at);
        if (environment === DEFAULT_ENVIRONMENT) {
          control
            .prepare(
              `INSERT INTO active_release (singleton, release_id) VALUES (1, ?)
               ON CONFLICT(singleton) DO UPDATE SET release_id = excluded.release_id`,
            )
            .run(targetReleaseId);
        }
        return toSnap;
      });
    },

    pinInvocation(releaseId) {
      const at = iso(clock.now());
      transaction(control, () => {
        const row = control
          .prepare(`SELECT pin_count FROM release_pins WHERE release_id = ?`)
          .get(releaseId) as { pin_count: number } | undefined;
        if (row) {
          control
            .prepare(
              `UPDATE release_pins SET pin_count = pin_count + 1, updated_at = ? WHERE release_id = ?`,
            )
            .run(at, releaseId);
        } else {
          // Ensure release exists
          const rel = control.prepare(`SELECT 1 AS x FROM releases WHERE id = ?`).get(releaseId);
          if (!rel) throw new PlatformError('NOT_FOUND', 'Unknown release');
          control
            .prepare(
              `INSERT INTO release_pins (release_id, pin_count, updated_at) VALUES (?, 1, ?)`,
            )
            .run(releaseId, at);
        }
      });
    },

    unpinInvocation(releaseId) {
      const at = iso(clock.now());
      transaction(control, () => {
        const row = control
          .prepare(`SELECT pin_count FROM release_pins WHERE release_id = ?`)
          .get(releaseId) as { pin_count: number } | undefined;
        if (!row || row.pin_count <= 0) {
          throw new PlatformError('CONFLICT', 'no in-flight pins to unpin');
        }
        control
          .prepare(
            `UPDATE release_pins SET pin_count = pin_count - 1, updated_at = ? WHERE release_id = ?`,
          )
          .run(at, releaseId);
      });
    },

    getPinCount(releaseId) {
      const row = control
        .prepare(`SELECT pin_count FROM release_pins WHERE release_id = ?`)
        .get(releaseId) as { pin_count: number } | undefined;
      return row?.pin_count ?? 0;
    },

    isGrantLive(grantId) {
      const row = control.prepare(`SELECT revoked_at FROM grants WHERE id = ?`).get(grantId) as
        { revoked_at: string | null } | undefined;
      return row !== undefined && row.revoked_at === null;
    },

    listLiveInstallationGrants(installationId) {
      return listGrants(control).filter(
        (g) => g.subject.kind === 'installation' && g.subject.id === installationId,
      );
    },

    applyApprovedGrants(input) {
      for (const g of input.grants) {
        createGrant(control, {
          subjectKind: 'installation',
          subjectId: input.installationId,
          resource: g.resource,
          operations: g.operations,
          fields: g.fields,
          createdBy: input.createdBy,
          clock,
        });
      }
    },

    revokeInstallationGrants(installationId) {
      const live = listGrants(control).filter(
        (g) => g.subject.kind === 'installation' && g.subject.id === installationId,
      );
      for (const g of live) {
        revokeGrant(control, g.id, clock);
      }
    },

    ensureInstallation(input) {
      return transaction(control, () => {
        const existing = control
          .prepare(
            `SELECT id, principal_id FROM installations
             WHERE app_id = ? AND status <> 'uninstalled'`,
          )
          .get(input.appId) as { id: string; principal_id: string } | undefined;
        if (existing) {
          control
            .prepare(`UPDATE installations SET version = ?, status = ? WHERE id = ?`)
            .run(input.version, input.status ?? 'active', existing.id);
          return { installationId: existing.id, principalId: existing.principal_id };
        }
        const principalId = ids.principalId();
        const installationId = ids.installationId();
        const at = iso(clock.now());
        control
          .prepare(
            `INSERT INTO principals (id, kind, name, created_at, disabled_at)
             VALUES (?, 'app', ?, ?, NULL)`,
          )
          .run(principalId, input.appId, at);
        control
          .prepare(
            `INSERT INTO installations
               (id, app_id, version, principal_id, status, config_json, installed_at)
             VALUES (?, ?, ?, ?, ?, '{}', ?)`,
          )
          .run(
            installationId,
            input.appId,
            input.version,
            principalId,
            input.status ?? 'active',
            at,
          );
        return { installationId, principalId };
      });
    },

    disableInstallation(installationId) {
      transaction(control, () => {
        control
          .prepare(`UPDATE installations SET status = 'disabled' WHERE id = ?`)
          .run(installationId);
        api.revokeInstallationGrants(installationId);
      });
    },

    recoverActivations(environment = DEFAULT_ENVIRONMENT) {
      const rolledForward: string[] = [];
      const rolledBack: string[] = [];
      const open = control
        .prepare(
          `SELECT * FROM activation_journal
           WHERE environment_id = ?
             AND state IN ('planned', 'migrating', 'verified', 'failed')
           ORDER BY created_at`,
        )
        .all(environment) as Array<{
        id: string;
        release_id: string;
        from_release_id: string | null;
        environment_id: string;
        state: string;
        plan_digest: string | null;
        detail_json: string | null;
        created_at: string;
        updated_at: string;
      }>;

      for (const row of open) {
        const action = recoveryAction(row.state as ActivationState);
        if (action === 'roll_forward') {
          try {
            const current = control
              .prepare(`SELECT release_id FROM release_pointer WHERE environment_id = ?`)
              .get(environment) as { release_id: string } | undefined;
            api.activateRelease(row.release_id, {
              expectedActiveReleaseId: current?.release_id ?? row.from_release_id,
              environment,
            });
            rolledForward.push(row.id);
          } catch {
            // If activate fails, mark failed then roll back journal.
            if (canTransition(row.state as ActivationState, 'failed')) {
              api.transitionJournal(row.id, 'failed', { recovery: 'activate_failed' });
            }
            api.transitionJournal(row.id, 'rolled_back', { recovery: 'roll_back' });
            rolledBack.push(row.id);
          }
        } else if (action === 'roll_back') {
          const from = row.state as ActivationState;
          if (from !== 'failed' && canTransition(from, 'failed')) {
            api.transitionJournal(row.id, 'failed', { recovery: 'interrupted' });
          }
          if (canTransition('failed', 'rolled_back') || from === 'failed') {
            const cur = control
              .prepare(`SELECT state FROM activation_journal WHERE id = ?`)
              .get(row.id) as { state: string };
            if (cur.state !== 'rolled_back') {
              api.transitionJournal(row.id, 'rolled_back', { recovery: 'roll_back' });
            }
          }
          rolledBack.push(row.id);
        }
      }
      return { rolledForward, rolledBack };
    },
  };

  return api;
}
