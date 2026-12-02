/**
 * Sync durable workflow definitions from the active release's artifacts.
 *
 * Phase 12 registered IR only via fixtures/admin; Phase 16 wires installed-app
 * manifests (`defineWorkflow` → `contracts/workflows/*`) into the host store and
 * keeps them aligned across install/upgrade/uninstall/restart.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Digest, JsonValue } from '@meitheal/contracts';
import { loadArtifactPath, type AppRegistry, type WorkflowsStore } from '@meitheal/adapter-sqlite';
import { validateWorkflowIR, type WorkflowIR } from '@meitheal/workflows';
import type { Logger } from '../runtime/logger.js';

export interface WorkflowRegisterPort {
  registerDefinition(input: {
    installationId: string;
    appId: string;
    releaseId?: string;
    ir: unknown;
  }): { workflowId: string; version: string; irDigest: string };
}

export interface SyncWorkflowsOptions {
  readonly db: DatabaseSync;
  readonly registry: AppRegistry;
  readonly artifactsRoot: string;
  readonly store: WorkflowsStore;
  readonly register: WorkflowRegisterPort['registerDefinition'];
  readonly resolveInstallationId: (appId: string, version: string) => string | undefined;
  readonly logger?: Logger;
}

function loadWorkflowIrFromArtifact(
  artifactDir: string,
  workflowId: string,
  version: string,
): WorkflowIR | undefined {
  const rel = `contracts/workflows/${workflowId}@${version}.json`;
  const abs = join(artifactDir, ...rel.split('/'));
  if (!existsSync(abs)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(abs, 'utf8')) as unknown;
    const validated = validateWorkflowIR(raw);
    if (!validated.ok) return undefined;
    return raw as WorkflowIR;
  } catch {
    return undefined;
  }
}

/**
 * Rebuild workflow_definitions from active release pins that provide workflows.
 * Removes definitions for installations that are no longer active.
 */
export function syncWorkflowsFromActiveRelease(options: SyncWorkflowsOptions): {
  registered: number;
  removed: number;
  missingIr: number;
} {
  const active = options.registry.getActiveRelease();
  const desiredKeys = new Set<string>();
  let registered = 0;
  let missingIr = 0;

  if (active) {
    for (const pin of active.apps) {
      if (pin.status !== 'active') continue;
      const published = options.registry.getVersion(pin.appId, pin.version);
      if (!published) continue;
      const workflows = published.manifest.provides.workflows;
      if (!workflows || workflows.length === 0) continue;
      const installationId = options.resolveInstallationId(pin.appId, pin.version);
      if (!installationId) continue;
      const artifactDir = loadArtifactPath(options.artifactsRoot, pin.artifactDigest as Digest);
      if (!artifactDir) {
        options.logger?.log('warn', 'workflows.sync.artifact_missing', {
          appId: pin.appId,
          digest: pin.artifactDigest,
        });
        continue;
      }
      for (const wf of workflows) {
        const ir = loadWorkflowIrFromArtifact(artifactDir, wf.id, wf.version);
        if (!ir) {
          missingIr += 1;
          options.logger?.log('warn', 'workflows.sync.ir_missing', {
            appId: pin.appId,
            workflowId: wf.id,
            version: wf.version,
          });
          continue;
        }
        options.register({
          installationId,
          appId: pin.appId,
          releaseId: active.releaseId,
          ir,
        });
        desiredKeys.add(`${wf.id}@${wf.version}@${installationId}`);
        registered += 1;
      }
    }
  }

  // Drop definitions that are no longer provided by an active pin (uninstall / disable / upgrade).
  // Leave alone any definition whose installationId is not in the installations table
  // (fixture / admin-registered IR used by Phase 12 gate).
  let removed = 0;
  for (const def of options.store.listDefinitions({ limit: 2000 })) {
    const key = `${def.id}@${def.version}@${def.installationId}`;
    if (desiredKeys.has(key)) continue;
    const inst = options.db
      .prepare(`SELECT status FROM installations WHERE id = ?`)
      .get(def.installationId) as { status: string } | undefined;
    if (!inst) continue;
    const changes = options.db
      .prepare(
        `DELETE FROM workflow_definitions
         WHERE id = ? AND version = ? AND installation_id = ?`,
      )
      .run(def.id, def.version, def.installationId);
    removed += Number(changes.changes ?? 0);
  }

  options.logger?.log('info', 'workflows.sync.done', { registered, removed, missingIr });
  return { registered, removed, missingIr };
}

/** JSON-safe helper for tests asserting IR was written into an artifact. */
export function readWorkflowContract(
  artifactDir: string,
  workflowId: string,
  version: string,
): JsonValue | undefined {
  const abs = join(artifactDir, 'contracts', 'workflows', `${workflowId}@${version}.json`);
  if (!existsSync(abs)) return undefined;
  return JSON.parse(readFileSync(abs, 'utf8')) as JsonValue;
}
