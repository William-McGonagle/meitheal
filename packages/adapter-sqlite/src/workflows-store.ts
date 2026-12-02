/**
 * Control-plane persistence for durable workflow runs (Phase 12.07).
 */

import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, canonicalize, type Digest, type JsonValue } from '@meitheal/contracts';
import { transaction } from './driver.js';
import type { Clock } from './identity.js';

const systemClock: Clock = { now: () => new Date() };
const iso = (d: Date): string => d.toISOString();

export type WorkflowRunStatus = 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';
export type WorkflowApprovalStatus = 'pending' | 'approved' | 'denied' | 'timed_out' | 'cancelled';
export type WorkflowTimerStatus = 'pending' | 'fired' | 'cancelled';

export interface WorkflowDefinitionRow {
  readonly id: string;
  readonly version: string;
  readonly installationId: string;
  readonly appId: string;
  readonly releaseId: string | null;
  readonly irJson: string;
  readonly irDigest: string;
  readonly triggersJson: string;
  readonly createdAt: string;
}

export interface WorkflowRunRow {
  readonly id: string;
  readonly workflowId: string;
  readonly workflowVersion: string;
  readonly installationId: string;
  readonly appId: string;
  readonly releaseId: string | null;
  readonly irDigest: string;
  readonly irJson: string;
  readonly status: WorkflowRunStatus;
  readonly triggerKind: 'manual' | 'event' | 'schedule' | 'ctx';
  readonly triggerEventId: string | null;
  readonly actorUserId: string | null;
  readonly inputJson: string;
  readonly stateJson: string;
  readonly resultJson: string | null;
  readonly errorJson: string | null;
  readonly dedupeKey: string | null;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
}

export interface WorkflowApprovalRow {
  readonly id: string;
  readonly runId: string;
  readonly stepId: string;
  readonly status: WorkflowApprovalStatus;
  readonly messageJson: string | null;
  readonly timeoutAt: string | null;
  readonly decidedBy: string | null;
  readonly comment: string | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
}

export interface WorkflowTimerRow {
  readonly id: string;
  readonly runId: string;
  readonly stepId: string;
  readonly fireAt: string;
  readonly status: WorkflowTimerStatus;
  readonly createdAt: string;
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

export function digestIrJson(irJson: string): Digest {
  const hash = createHash('sha256').update(irJson, 'utf8').digest('hex');
  return `sha256:${hash}` as Digest;
}

function mapDef(row: Record<string, unknown>): WorkflowDefinitionRow {
  return {
    id: String(row['id']),
    version: String(row['version']),
    installationId: String(row['installation_id']),
    appId: String(row['app_id']),
    releaseId: row['release_id'] == null ? null : String(row['release_id']),
    irJson: String(row['ir_json']),
    irDigest: String(row['ir_digest']),
    triggersJson: String(row['triggers_json']),
    createdAt: String(row['created_at']),
  };
}

function mapRun(row: Record<string, unknown>): WorkflowRunRow {
  return {
    id: String(row['id']),
    workflowId: String(row['workflow_id']),
    workflowVersion: String(row['workflow_version']),
    installationId: String(row['installation_id']),
    appId: String(row['app_id']),
    releaseId: row['release_id'] == null ? null : String(row['release_id']),
    irDigest: String(row['ir_digest']),
    irJson: String(row['ir_json']),
    status: String(row['status']) as WorkflowRunStatus,
    triggerKind: String(row['trigger_kind']) as WorkflowRunRow['triggerKind'],
    triggerEventId: row['trigger_event_id'] == null ? null : String(row['trigger_event_id']),
    actorUserId: row['actor_user_id'] == null ? null : String(row['actor_user_id']),
    inputJson: String(row['input_json']),
    stateJson: String(row['state_json']),
    resultJson: row['result_json'] == null ? null : String(row['result_json']),
    errorJson: row['error_json'] == null ? null : String(row['error_json']),
    dedupeKey: row['dedupe_key'] == null ? null : String(row['dedupe_key']),
    leaseOwner: row['lease_owner'] == null ? null : String(row['lease_owner']),
    leaseExpiresAt: row['lease_expires_at'] == null ? null : String(row['lease_expires_at']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    finishedAt: row['finished_at'] == null ? null : String(row['finished_at']),
  };
}

function mapApproval(row: Record<string, unknown>): WorkflowApprovalRow {
  return {
    id: String(row['id']),
    runId: String(row['run_id']),
    stepId: String(row['step_id']),
    status: String(row['status']) as WorkflowApprovalStatus,
    messageJson: row['message_json'] == null ? null : String(row['message_json']),
    timeoutAt: row['timeout_at'] == null ? null : String(row['timeout_at']),
    decidedBy: row['decided_by'] == null ? null : String(row['decided_by']),
    comment: row['comment'] == null ? null : String(row['comment']),
    createdAt: String(row['created_at']),
    decidedAt: row['decided_at'] == null ? null : String(row['decided_at']),
  };
}

function mapTimer(row: Record<string, unknown>): WorkflowTimerRow {
  return {
    id: String(row['id']),
    runId: String(row['run_id']),
    stepId: String(row['step_id']),
    fireAt: String(row['fire_at']),
    status: String(row['status']) as WorkflowTimerStatus,
    createdAt: String(row['created_at']),
  };
}

export interface WorkflowsStore {
  upsertDefinition(input: {
    id: string;
    version: string;
    installationId: string;
    appId: string;
    releaseId?: string;
    ir: JsonValue;
    triggers: JsonValue;
  }): WorkflowDefinitionRow;
  listDefinitions(filter?: { appId?: string; limit?: number }): WorkflowDefinitionRow[];
  getDefinition(
    id: string,
    version: string,
    installationId: string,
  ): WorkflowDefinitionRow | undefined;
  findDefinitionsByEvent(eventContractId: string): WorkflowDefinitionRow[];
  /** Remove all workflow definitions registered for an installation (uninstall/disable). */
  deleteDefinitionsForInstallation(installationId: string): number;
  insertRun(input: {
    workflowId: string;
    workflowVersion: string;
    installationId: string;
    appId: string;
    releaseId?: string;
    irJson: string;
    irDigest: string;
    status: WorkflowRunStatus;
    triggerKind: WorkflowRunRow['triggerKind'];
    triggerEventId?: string;
    actorUserId?: string;
    input: JsonValue;
    state: JsonValue;
    dedupeKey?: string;
  }): WorkflowRunRow;
  getRun(id: string): WorkflowRunRow | undefined;
  listRuns(filter?: {
    status?: WorkflowRunStatus;
    workflowId?: string;
    limit?: number;
  }): WorkflowRunRow[];
  updateRunState(input: {
    id: string;
    status: WorkflowRunStatus;
    state: JsonValue;
    result?: JsonValue;
    error?: JsonValue;
    finished?: boolean;
  }): WorkflowRunRow;
  upsertStepResult(input: {
    runId: string;
    stepId: string;
    attempt: number;
    status: string;
    output?: JsonValue;
    error?: JsonValue;
  }): void;
  insertApproval(input: {
    runId: string;
    stepId: string;
    message?: JsonValue;
    timeoutAt?: string;
  }): WorkflowApprovalRow;
  listApprovals(filter?: {
    status?: WorkflowApprovalStatus;
    limit?: number;
  }): WorkflowApprovalRow[];
  getApproval(id: string): WorkflowApprovalRow | undefined;
  getApprovalForStep(runId: string, stepId: string): WorkflowApprovalRow | undefined;
  decideApproval(input: {
    id: string;
    decision: 'approved' | 'denied';
    decidedBy: string;
    comment?: string;
  }): WorkflowApprovalRow;
  insertTimer(input: { runId: string; stepId: string; fireAt: string }): WorkflowTimerRow;
  listDueTimers(now: Date, limit?: number): WorkflowTimerRow[];
  markTimerFired(id: string): void;
  cancelTimersForRun(runId: string): void;
}

export function createWorkflowsStore(db: DatabaseSync, clock: Clock = systemClock): WorkflowsStore {
  const nowIso = (d?: Date): string => iso(d ?? clock.now());

  return {
    upsertDefinition(input) {
      const irJson = canonicalize(input.ir);
      const irDigest = digestIrJson(irJson);
      const triggersJson = canonicalize(input.triggers);
      const createdAt = nowIso();
      db.prepare(
        `INSERT INTO workflow_definitions
          (id, version, installation_id, app_id, release_id, ir_json, ir_digest, triggers_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id, version, installation_id) DO UPDATE SET
           ir_json = excluded.ir_json,
           ir_digest = excluded.ir_digest,
           triggers_json = excluded.triggers_json,
           release_id = excluded.release_id,
           app_id = excluded.app_id`,
      ).run(
        input.id,
        input.version,
        input.installationId,
        input.appId,
        input.releaseId ?? null,
        irJson,
        irDigest,
        triggersJson,
        createdAt,
      );
      return this.getDefinition(input.id, input.version, input.installationId)!;
    },

    listDefinitions(filter) {
      const limit = filter?.limit ?? 200;
      if (filter?.appId) {
        return (
          db
            .prepare(
              `SELECT * FROM workflow_definitions WHERE app_id = ? ORDER BY id, version LIMIT ?`,
            )
            .all(filter.appId, limit) as Record<string, unknown>[]
        ).map(mapDef);
      }
      return (
        db
          .prepare(`SELECT * FROM workflow_definitions ORDER BY id, version LIMIT ?`)
          .all(limit) as Record<string, unknown>[]
      ).map(mapDef);
    },

    getDefinition(id, version, installationId) {
      const row = db
        .prepare(
          `SELECT * FROM workflow_definitions
           WHERE id = ? AND version = ? AND installation_id = ?`,
        )
        .get(id, version, installationId) as Record<string, unknown> | undefined;
      return row ? mapDef(row) : undefined;
    },

    findDefinitionsByEvent(eventContractId) {
      const rows = db.prepare(`SELECT * FROM workflow_definitions`).all() as Record<
        string,
        unknown
      >[];
      return rows.map(mapDef).filter((d) => {
        try {
          const triggers = JSON.parse(d.triggersJson) as Array<{
            kind?: string;
            eventContractId?: string;
          }>;
          return triggers.some((t) => t.kind === 'event' && t.eventContractId === eventContractId);
        } catch {
          return false;
        }
      });
    },

    deleteDefinitionsForInstallation(installationId) {
      const result = db
        .prepare(`DELETE FROM workflow_definitions WHERE installation_id = ?`)
        .run(installationId);
      return Number(result.changes ?? 0);
    },

    insertRun(input) {
      if (input.dedupeKey) {
        const existing = db
          .prepare(
            `SELECT * FROM workflow_runs
             WHERE installation_id = ? AND dedupe_key = ?`,
          )
          .get(input.installationId, input.dedupeKey) as Record<string, unknown> | undefined;
        if (existing) return mapRun(existing);
      }
      const id = newId('wfrun');
      const createdAt = nowIso();
      try {
        db.prepare(
          `INSERT INTO workflow_runs (
             id, workflow_id, workflow_version, installation_id, app_id, release_id,
             ir_digest, ir_json, status, trigger_kind, trigger_event_id, actor_user_id,
             input_json, state_json, result_json, error_json, dedupe_key,
             lease_owner, lease_expires_at, created_at, updated_at, finished_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?, NULL)`,
        ).run(
          id,
          input.workflowId,
          input.workflowVersion,
          input.installationId,
          input.appId,
          input.releaseId ?? null,
          input.irDigest,
          input.irJson,
          input.status,
          input.triggerKind,
          input.triggerEventId ?? null,
          input.actorUserId ?? null,
          canonicalize(input.input),
          canonicalize(input.state),
          input.dedupeKey ?? null,
          createdAt,
          createdAt,
        );
      } catch (err) {
        if (input.dedupeKey) {
          const existing = db
            .prepare(
              `SELECT * FROM workflow_runs
               WHERE installation_id = ? AND dedupe_key = ?`,
            )
            .get(input.installationId, input.dedupeKey) as Record<string, unknown> | undefined;
          if (existing) return mapRun(existing);
        }
        throw err;
      }
      return this.getRun(id)!;
    },

    getRun(id) {
      const row = db.prepare(`SELECT * FROM workflow_runs WHERE id = ?`).get(id) as
        Record<string, unknown> | undefined;
      return row ? mapRun(row) : undefined;
    },

    listRuns(filter) {
      const limit = filter?.limit ?? 200;
      if (filter?.status && filter?.workflowId) {
        return (
          db
            .prepare(
              `SELECT * FROM workflow_runs
               WHERE status = ? AND workflow_id = ?
               ORDER BY created_at DESC LIMIT ?`,
            )
            .all(filter.status, filter.workflowId, limit) as Record<string, unknown>[]
        ).map(mapRun);
      }
      if (filter?.status) {
        return (
          db
            .prepare(
              `SELECT * FROM workflow_runs WHERE status = ? ORDER BY created_at DESC LIMIT ?`,
            )
            .all(filter.status, limit) as Record<string, unknown>[]
        ).map(mapRun);
      }
      if (filter?.workflowId) {
        return (
          db
            .prepare(
              `SELECT * FROM workflow_runs WHERE workflow_id = ? ORDER BY created_at DESC LIMIT ?`,
            )
            .all(filter.workflowId, limit) as Record<string, unknown>[]
        ).map(mapRun);
      }
      return (
        db
          .prepare(`SELECT * FROM workflow_runs ORDER BY created_at DESC LIMIT ?`)
          .all(limit) as Record<string, unknown>[]
      ).map(mapRun);
    },

    updateRunState(input) {
      const updatedAt = nowIso();
      const finishedAt = input.finished ? updatedAt : null;
      db.prepare(
        `UPDATE workflow_runs SET
           status = ?,
           state_json = ?,
           result_json = COALESCE(?, result_json),
           error_json = COALESCE(?, error_json),
           updated_at = ?,
           finished_at = COALESCE(?, finished_at)
         WHERE id = ?`,
      ).run(
        input.status,
        canonicalize(input.state),
        input.result !== undefined ? canonicalize(input.result) : null,
        input.error !== undefined ? canonicalize(input.error) : null,
        updatedAt,
        finishedAt,
        input.id,
      );
      const row = this.getRun(input.id);
      if (!row) throw new PlatformError('NOT_FOUND', `workflow run ${input.id} not found`);
      return row;
    },

    upsertStepResult(input) {
      const updatedAt = nowIso();
      db.prepare(
        `INSERT INTO workflow_step_results
           (run_id, step_id, attempt, status, output_json, error_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, step_id, attempt) DO UPDATE SET
           status = excluded.status,
           output_json = excluded.output_json,
           error_json = excluded.error_json,
           updated_at = excluded.updated_at`,
      ).run(
        input.runId,
        input.stepId,
        input.attempt,
        input.status,
        input.output !== undefined ? canonicalize(input.output) : null,
        input.error !== undefined ? canonicalize(input.error) : null,
        updatedAt,
      );
    },

    insertApproval(input) {
      const existing = this.getApprovalForStep(input.runId, input.stepId);
      if (existing) return existing;
      const id = newId('wfapr');
      const createdAt = nowIso();
      db.prepare(
        `INSERT INTO workflow_approvals
           (id, run_id, step_id, status, message_json, timeout_at, decided_by, comment, created_at, decided_at)
         VALUES (?, ?, ?, 'pending', ?, ?, NULL, NULL, ?, NULL)`,
      ).run(
        id,
        input.runId,
        input.stepId,
        input.message !== undefined ? canonicalize(input.message) : null,
        input.timeoutAt ?? null,
        createdAt,
      );
      return this.getApproval(id)!;
    },

    listApprovals(filter) {
      const limit = filter?.limit ?? 200;
      if (filter?.status) {
        return (
          db
            .prepare(
              `SELECT * FROM workflow_approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?`,
            )
            .all(filter.status, limit) as Record<string, unknown>[]
        ).map(mapApproval);
      }
      return (
        db
          .prepare(`SELECT * FROM workflow_approvals ORDER BY created_at DESC LIMIT ?`)
          .all(limit) as Record<string, unknown>[]
      ).map(mapApproval);
    },

    getApproval(id) {
      const row = db.prepare(`SELECT * FROM workflow_approvals WHERE id = ?`).get(id) as
        Record<string, unknown> | undefined;
      return row ? mapApproval(row) : undefined;
    },

    getApprovalForStep(runId, stepId) {
      const row = db
        .prepare(`SELECT * FROM workflow_approvals WHERE run_id = ? AND step_id = ?`)
        .get(runId, stepId) as Record<string, unknown> | undefined;
      return row ? mapApproval(row) : undefined;
    },

    decideApproval(input) {
      const existing = this.getApproval(input.id);
      if (!existing) throw new PlatformError('NOT_FOUND', `approval ${input.id} not found`);
      if (existing.status !== 'pending') {
        throw new PlatformError('CONFLICT', `approval ${input.id} already ${existing.status}`);
      }
      const decidedAt = nowIso();
      db.prepare(
        `UPDATE workflow_approvals SET
           status = ?, decided_by = ?, comment = ?, decided_at = ?
         WHERE id = ? AND status = 'pending'`,
      ).run(
        input.decision === 'approved' ? 'approved' : 'denied',
        input.decidedBy,
        input.comment ?? null,
        decidedAt,
        input.id,
      );
      return this.getApproval(input.id)!;
    },

    insertTimer(input) {
      const id = newId('wftmr');
      const createdAt = nowIso();
      try {
        db.prepare(
          `INSERT INTO workflow_timers (id, run_id, step_id, fire_at, status, created_at)
           VALUES (?, ?, ?, ?, 'pending', ?)`,
        ).run(id, input.runId, input.stepId, input.fireAt, createdAt);
      } catch {
        const existing = db
          .prepare(
            `SELECT * FROM workflow_timers
             WHERE run_id = ? AND step_id = ? AND fire_at = ?`,
          )
          .get(input.runId, input.stepId, input.fireAt) as Record<string, unknown> | undefined;
        if (existing) return mapTimer(existing);
        throw new PlatformError('CONFLICT', 'timer insert failed');
      }
      return mapTimer(
        db.prepare(`SELECT * FROM workflow_timers WHERE id = ?`).get(id) as Record<string, unknown>,
      );
    },

    listDueTimers(now, limit = 64) {
      return (
        db
          .prepare(
            `SELECT * FROM workflow_timers
             WHERE status = 'pending' AND fire_at <= ?
             ORDER BY fire_at ASC LIMIT ?`,
          )
          .all(iso(now), limit) as Record<string, unknown>[]
      ).map(mapTimer);
    },

    markTimerFired(id) {
      db.prepare(
        `UPDATE workflow_timers SET status = 'fired' WHERE id = ? AND status = 'pending'`,
      ).run(id);
    },

    cancelTimersForRun(runId) {
      db.prepare(
        `UPDATE workflow_timers SET status = 'cancelled' WHERE run_id = ? AND status = 'pending'`,
      ).run(runId);
    },
  };
}

/** Test helper: run a store mutation inside a control transaction. */
export function withWorkflowTx<T>(db: DatabaseSync, fn: () => T): T {
  return transaction(db, fn);
}
