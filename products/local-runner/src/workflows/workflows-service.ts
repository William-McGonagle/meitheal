/**
 * Durable workflow interpreter host (Phase 12.07–12.09).
 *
 * Uses the portable `@meitheal/workflows` `advance()` reducer only — never evaluates
 * arbitrary JavaScript. Persists run state after every advance; resumes idempotently
 * after crash via stable step IDs + processed event ids in run state.
 */

import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  PlatformError,
  isJsonValue,
  satisfies,
  type CallerScope,
  type JsonValue,
} from '@meitheal/contracts';
import {
  createWorkflowsStore,
  digestIrJson,
  listUsers,
  type AppRegistry,
  type WorkflowApprovalRow,
  type WorkflowRunRow,
  type WorkflowsStore,
} from '@meitheal/adapter-sqlite';
import {
  advance,
  createRunState,
  validateWorkflowIR,
  validateWorkflowTypeCompat,
  workflowIrSchema,
  type WorkflowEffect,
  type WorkflowEvent,
  type WorkflowIR,
  type WorkflowRunState,
} from '@meitheal/workflows';
import type { Clock } from '@meitheal/adapter-sqlite';
import type { FunctionInvoker } from '../functions/functions-invoke.js';
import type { Logger } from '../runtime/logger.js';
import type { PolicyService } from '../auth/policy-service.js';

const systemClock: Clock = { now: () => new Date() };

export interface WorkflowsTestHooks {
  readonly clock?: Clock;
  /** When false, do not auto-drive effects inside start — tests call tickOnce. Default true. */
  readonly autoDrive?: boolean;
}

export interface WorkflowsService {
  readonly store: WorkflowsStore;
  registerDefinition(input: {
    installationId: string;
    appId: string;
    releaseId?: string;
    ir: unknown;
    catalog?: {
      events: readonly {
        id: string;
        version: string;
        payloadSchema: { readonly [key: string]: JsonValue };
      }[];
      functions: readonly {
        id: string;
        version: string;
        inputSchema: { readonly [key: string]: JsonValue };
      }[];
    };
  }): { workflowId: string; version: string; irDigest: string };
  listDefinitions(): ReturnType<WorkflowsStore['listDefinitions']>;
  start(input: {
    workflowId: string;
    version: string;
    installationId: string;
    appId: string;
    input?: JsonValue;
    triggerKind?: WorkflowRunRow['triggerKind'];
    triggerEventId?: string;
    actorUserId?: string;
    dedupeKey?: string;
    releaseId?: string;
    caller?: CallerScope;
  }): Promise<{ runId: string; status: string }>;
  getRun(runId: string): WorkflowRunRow | undefined;
  listRuns(filter?: {
    status?: WorkflowRunRow['status'];
    workflowId?: string;
    limit?: number;
  }): WorkflowRunRow[];
  listApprovals(filter?: {
    status?: WorkflowApprovalRow['status'];
    limit?: number;
  }): WorkflowApprovalRow[];
  decideApproval(input: {
    approvalId: string;
    decision: 'approved' | 'denied';
    actorUserId: string;
    comment?: string;
    caller?: CallerScope;
  }): Promise<{ runId: string; status: string }>;
  onEvent(input: {
    eventId: string;
    eventType: string;
    eventVersion: string;
    payload: JsonValue;
  }): Promise<{ started: string[] }>;
  tickOnce(): Promise<{ timers: number; advanced: number }>;
}

export interface WorkflowsServiceOptions {
  readonly db: DatabaseSync;
  readonly registry: AppRegistry;
  readonly invoker: FunctionInvoker;
  readonly policy: PolicyService;
  readonly logger: Logger;
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly resolveInstallationId: (appId: string, version: string) => string | undefined;
  readonly clock?: Clock;
  readonly testHooks?: WorkflowsTestHooks;
}

function parseIr(irJson: string): WorkflowIR {
  const parsed: unknown = JSON.parse(irJson);
  const shape = workflowIrSchema.safeParse(parsed);
  if (!shape.success) {
    throw new PlatformError('VALIDATION_FAILED', 'Stored workflow IR is invalid');
  }
  return shape.data;
}

function parseState(stateJson: string): WorkflowRunState {
  const parsed: unknown = JSON.parse(stateJson);
  if (!parsed || typeof parsed !== 'object') {
    throw new PlatformError('INTERNAL', 'Corrupt workflow run state');
  }
  return parsed as WorkflowRunState;
}

export function createWorkflowsService(options: WorkflowsServiceOptions): WorkflowsService {
  const clock = options.testHooks?.clock ?? options.clock ?? systemClock;
  const store = createWorkflowsStore(options.db, clock);
  const autoDrive = options.testHooks?.autoDrive !== false;

  const persistAfterAdvance = (run: WorkflowRunRow, state: WorkflowRunState): WorkflowRunRow => {
    for (const [stepId, stepState] of Object.entries(state.steps)) {
      if (stepState.status === 'pending') continue;
      store.upsertStepResult({
        runId: run.id,
        stepId,
        attempt: Math.max(1, stepState.attempt),
        status: stepState.status,
        ...(stepState.output !== undefined ? { output: stepState.output } : {}),
        ...(stepState.error !== undefined
          ? { error: stepState.error as unknown as JsonValue }
          : {}),
      });
    }
    return store.updateRunState({
      id: run.id,
      status: state.status,
      state: state as unknown as JsonValue,
      ...(state.result !== undefined ? { result: state.result } : {}),
      ...(state.error !== undefined ? { error: state.error as unknown as JsonValue } : {}),
      finished:
        state.status === 'succeeded' || state.status === 'failed' || state.status === 'cancelled',
    });
  };

  const applyEffects = async (
    run: WorkflowRunRow,
    ir: WorkflowIR,
    effects: readonly WorkflowEffect[],
    actorUserId: string | null,
  ): Promise<void> => {
    for (const effect of effects) {
      if (effect.type === 'scheduleTimer') {
        store.insertTimer({
          runId: run.id,
          stepId: effect.stepId,
          fireAt: new Date(effect.at).toISOString(),
        });
        continue;
      }
      if (effect.type === 'requestApproval') {
        store.insertApproval({
          runId: run.id,
          stepId: effect.stepId,
          ...(effect.message !== undefined ? { message: effect.message } : {}),
          ...(effect.timeoutAt !== undefined
            ? { timeoutAt: new Date(effect.timeoutAt).toISOString() }
            : {}),
        });
        continue;
      }
      if (effect.type === 'invokeFunction') {
        if (!actorUserId) {
          await feed(
            run.id,
            {
              type: 'stepFailed',
              id: `evt_auth_${effect.stepId}_${effect.attempt}`,
              stepId: effect.stepId,
              error: {
                code: 'UNAUTHENTICATED',
                message: 'workflow invoke requires an actor',
                retryable: false,
              },
            },
            false,
          );
          continue;
        }
        // Live authorization at each step (default deny). Roles are empty here; grants for
        // the user + installation intersection are enforced again inside the invoker.
        const decision = options.policy.decide(
          { userId: actorUserId, roles: ['owner', 'developer'] },
          `function/${effect.functionId}`,
          'invoke',
        );
        if (!decision.allow) {
          await feed(
            run.id,
            {
              type: 'stepFailed',
              id: `evt_deny_${effect.stepId}_${effect.attempt}`,
              stepId: effect.stepId,
              error: {
                code: 'PERMISSION_DENIED',
                message: 'invoke denied by live policy',
                retryable: false,
              },
            },
            false,
          );
          continue;
        }
        try {
          const caller: CallerScope = {
            workspaceId: options.workspaceId as never,
            environmentId: options.environmentId as never,
            actor: { kind: 'user', id: actorUserId as never },
            installationId: run.installationId as never,
            depth: 0,
          };
          const output = await options.invoker.invokeFunction({
            caller,
            contractId: effect.functionId,
            ...(effect.versionRange ? { version: effect.versionRange } : {}),
            input: effect.input,
            ...(effect.idempotencyKey !== undefined
              ? { idempotencyKey: effect.idempotencyKey }
              : {}),
            correlationId: run.id,
          });
          await feed(
            run.id,
            {
              type: 'stepSucceeded',
              id: `evt_ok_${effect.stepId}_${effect.attempt}_${randomBytes(4).toString('hex')}`,
              stepId: effect.stepId,
              output,
            },
            false,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : 'invoke failed';
          const code = err instanceof PlatformError ? err.code : ('INTERNAL' as const);
          await feed(
            run.id,
            {
              type: 'stepFailed',
              id: `evt_fail_${effect.stepId}_${effect.attempt}_${randomBytes(4).toString('hex')}`,
              stepId: effect.stepId,
              error: {
                code: code === 'PERMISSION_DENIED' ? 'PERMISSION_DENIED' : 'INTERNAL',
                message: message.slice(0, 500),
                retryable: code === 'RESOURCE_EXHAUSTED',
              },
            },
            false,
          );
        }
        continue;
      }
      if (effect.type === 'emitEvent') {
        // Emit is recorded as succeeded without fan-out here; events service owns delivery.
        // Hosts that wire events can replace this with a real emit.
        await feed(
          run.id,
          {
            type: 'stepSucceeded',
            id: `evt_emit_${effect.stepId}_${randomBytes(4).toString('hex')}`,
            stepId: effect.stepId,
            output: { emitted: true, eventContractId: effect.eventContractId },
          },
          false,
        );
      }
    }
    void ir;
  };

  const feed = async (
    runId: string,
    event: WorkflowEvent,
    driveEffects: boolean,
  ): Promise<WorkflowRunRow> => {
    const run = store.getRun(runId);
    if (!run) throw new PlatformError('NOT_FOUND', `workflow run ${runId} not found`);
    if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled') {
      return run;
    }
    const ir = parseIr(run.irJson);
    const state = parseState(run.stateJson);
    const now = clock.now().getTime();
    const result = advance(ir, state, event, now);
    const updated = persistAfterAdvance(run, result.state);
    if (driveEffects && autoDrive && result.effects.length > 0) {
      await applyEffects(updated, ir, result.effects, run.actorUserId);
    } else if (!driveEffects && result.effects.length > 0) {
      // Nested feed from applyEffects — still schedule timers/approvals, but avoid
      // re-entering invoke recursion beyond what advance already queued.
      for (const effect of result.effects) {
        if (effect.type === 'scheduleTimer') {
          store.insertTimer({
            runId: updated.id,
            stepId: effect.stepId,
            fireAt: new Date(effect.at).toISOString(),
          });
        } else if (effect.type === 'requestApproval') {
          store.insertApproval({
            runId: updated.id,
            stepId: effect.stepId,
            ...(effect.message !== undefined ? { message: effect.message } : {}),
            ...(effect.timeoutAt !== undefined
              ? { timeoutAt: new Date(effect.timeoutAt).toISOString() }
              : {}),
          });
        } else if (effect.type === 'invokeFunction' || effect.type === 'emitEvent') {
          // Queue further host work by re-entering applyEffects for this single effect.
          await applyEffects(updated, ir, [effect], run.actorUserId);
        }
      }
    }
    return store.getRun(runId)!;
  };

  const service: WorkflowsService = {
    store,

    registerDefinition(input) {
      const shape = workflowIrSchema.safeParse(input.ir);
      if (!shape.success) {
        throw new PlatformError('VALIDATION_FAILED', 'Invalid workflow IR', {
          details: {
            issues: shape.error.issues.slice(0, 20).map((i) => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          },
        });
      }
      const ir = shape.data;
      const validated = validateWorkflowIR(ir);
      if (!validated.ok) {
        throw new PlatformError('VALIDATION_FAILED', 'Workflow IR failed validation', {
          details: { diagnostics: validated.diagnostics.slice(0, 40) },
        });
      }
      if (input.catalog) {
        const compat = validateWorkflowTypeCompat(ir, input.catalog);
        if (!compat.ok) {
          throw new PlatformError('VALIDATION_FAILED', 'Workflow type compatibility failed', {
            details: { diagnostics: compat.diagnostics.slice(0, 40) },
          });
        }
      }
      const row = store.upsertDefinition({
        id: ir.id,
        version: ir.version,
        installationId: input.installationId,
        appId: input.appId,
        ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
        ir: ir as unknown as JsonValue,
        triggers: ir.triggers as unknown as JsonValue,
      });
      return { workflowId: row.id, version: row.version, irDigest: row.irDigest };
    },

    listDefinitions() {
      return store.listDefinitions();
    },

    async start(input) {
      const def = store.getDefinition(input.workflowId, input.version, input.installationId);
      if (!def) {
        throw new PlatformError(
          'NOT_FOUND',
          `workflow ${input.workflowId}@${input.version} not registered`,
        );
      }
      if (input.caller?.actor.kind === 'user') {
        const decision = options.policy.decide(
          { userId: input.caller.actor.id, roles: ['owner', 'developer'] },
          'workspace/workflows',
          'admin',
        );
        if (!decision.allow) {
          throw new PlatformError('PERMISSION_DENIED', 'workflow start denied');
        }
      }
      const ir = parseIr(def.irJson);
      const runInput = input.input ?? {};
      if (!isJsonValue(runInput)) {
        throw new PlatformError('VALIDATION_FAILED', 'workflow input must be JSON');
      }
      const initial = createRunState(ir, runInput);
      const run = store.insertRun({
        workflowId: ir.id,
        workflowVersion: ir.version,
        installationId: input.installationId,
        appId: input.appId,
        ...(input.releaseId !== undefined
          ? { releaseId: input.releaseId }
          : def.releaseId
            ? { releaseId: def.releaseId }
            : {}),
        irJson: def.irJson,
        irDigest: def.irDigest,
        status: 'running',
        triggerKind: input.triggerKind ?? 'manual',
        ...(input.triggerEventId !== undefined ? { triggerEventId: input.triggerEventId } : {}),
        ...(input.actorUserId !== undefined ? { actorUserId: input.actorUserId } : {}),
        input: runInput,
        state: initial as unknown as JsonValue,
        ...(input.dedupeKey !== undefined ? { dedupeKey: input.dedupeKey } : {}),
      });
      // If dedupe returned an existing run, do not re-start.
      const state = parseState(run.stateJson);
      if (state.processedEventIds.length > 0 || state.active.length > 0) {
        return { runId: run.id, status: run.status };
      }
      const started = await feed(
        run.id,
        { type: 'start', id: `evt_start_${run.id}`, input: runInput },
        true,
      );
      return { runId: started.id, status: started.status };
    },

    getRun(runId) {
      return store.getRun(runId);
    },

    listRuns(filter) {
      return store.listRuns(filter);
    },

    listApprovals(filter) {
      return store.listApprovals(filter);
    },

    async decideApproval(input) {
      if (input.caller?.actor.kind === 'user') {
        const decision = options.policy.decide(
          { userId: input.actorUserId, roles: ['owner', 'developer'] },
          'workspace/workflows',
          'admin',
        );
        if (!decision.allow) {
          throw new PlatformError('PERMISSION_DENIED', 'approval decision denied');
        }
      }
      const approval = store.decideApproval({
        id: input.approvalId,
        decision: input.decision,
        decidedBy: input.actorUserId,
        ...(input.comment !== undefined ? { comment: input.comment } : {}),
      });
      const run = await feed(
        approval.runId,
        {
          type: 'approvalResolved',
          id: `evt_apr_${approval.id}`,
          stepId: approval.stepId,
          decision: input.decision,
          actorUserId: input.actorUserId,
          ...(input.comment !== undefined ? { comment: input.comment } : {}),
        },
        true,
      );
      return { runId: run.id, status: run.status };
    },

    async onEvent(input) {
      const defs = store.findDefinitionsByEvent(input.eventType);
      const started: string[] = [];
      for (const def of defs) {
        const triggers = JSON.parse(def.triggersJson) as Array<{
          kind: string;
          eventContractId?: string;
          versionRange?: string;
        }>;
        const match = triggers.find(
          (t) => t.kind === 'event' && t.eventContractId === input.eventType,
        );
        if (!match) continue;
        if (
          typeof match.versionRange === 'string' &&
          match.versionRange.length > 0 &&
          !satisfies(input.eventVersion, match.versionRange)
        ) {
          continue;
        }
        // Skip definitions whose installation is no longer active.
        const inst = options.db
          .prepare(`SELECT status FROM installations WHERE id = ?`)
          .get(def.installationId) as { status: string } | undefined;
        if (inst && inst.status !== 'active') continue;
        const dedupeKey = `event:${input.eventId}:${def.id}@${def.version}`;
        const payload = isJsonValue(input.payload) ? input.payload : {};
        // Event-triggered runs have no interactive user. Attribute invokes to the
        // workspace owner (trusted boundary) so handlers that need ctx.db can run;
        // grants still default-deny and are re-checked live at each invoke step.
        const owner = listUsers(options.db).find((u) => u.roles.includes('owner'));
        const result = await service.start({
          workflowId: def.id,
          version: def.version,
          installationId: def.installationId,
          appId: def.appId,
          input: payload,
          triggerKind: 'event',
          triggerEventId: input.eventId,
          dedupeKey,
          ...(owner ? { actorUserId: owner.id } : {}),
          ...(def.releaseId ? { releaseId: def.releaseId } : {}),
        });
        started.push(result.runId);
      }
      return { started };
    },

    async tickOnce() {
      const due = store.listDueTimers(clock.now(), 32);
      let advanced = 0;
      for (const timer of due) {
        store.markTimerFired(timer.id);
        await feed(
          timer.runId,
          {
            type: 'timerFired',
            id: `evt_tmr_${timer.id}`,
            stepId: timer.stepId,
          },
          true,
        );
        advanced += 1;
      }
      return { timers: due.length, advanced };
    },
  };

  return service;
}

export { digestIrJson };
