import type { MigrateRunStateResult, StepIR, WorkflowIR, WorkflowRunState } from './types.js';

function stepIndex(ir: WorkflowIR): Map<string, StepIR> {
  const m = new Map<string, StepIR>();
  for (const s of ir.steps) m.set(s.id, s);
  return m;
}

/**
 * Check whether an in-flight run can continue under `newIr`, keyed by stable step IDs.
 * Compatible when every completed/current step still exists with the same `kind`.
 * Does not rewrite history; returns a state pinned to the new version when compatible.
 */
export function migrateRunState(
  _oldIr: WorkflowIR,
  newIr: WorkflowIR,
  state: WorkflowRunState,
): MigrateRunStateResult {
  const reasons: string[] = [];
  const byId = stepIndex(newIr);

  for (const [stepId, stepState] of Object.entries(state.steps)) {
    if (stepState.status === 'pending' || stepState.status === 'skipped') continue;
    const neu = byId.get(stepId);
    if (!neu) {
      reasons.push(`step "${stepId}" (${stepState.status}) missing in new workflow`);
      continue;
    }
    const oldStep = _oldIr.steps.find((s) => s.id === stepId);
    if (oldStep && oldStep.kind !== neu.kind) {
      reasons.push(`step "${stepId}" kind changed from "${oldStep.kind}" to "${neu.kind}"`);
    }
  }

  for (const activeId of state.active) {
    if (!byId.has(activeId)) {
      reasons.push(`active step "${activeId}" missing in new workflow`);
    }
  }

  if (state.waiting) {
    const wid = state.waiting.stepId;
    if (!byId.has(wid)) {
      reasons.push(`waiting step "${wid}" missing in new workflow`);
    } else if (state.waiting.kind === 'parallel' || state.waiting.kind === 'map') {
      const neu = byId.get(wid)!;
      if (neu.kind !== state.waiting.kind) {
        reasons.push(`waiting step "${wid}" kind mismatch for ${state.waiting.kind}`);
      }
    }
  }

  if (reasons.length > 0) {
    return { compatible: false, reasons };
  }

  const migrated: WorkflowRunState = {
    ...state,
    workflowId: newIr.id,
    workflowVersion: newIr.version,
  };
  return { compatible: true, state: migrated, reasons: [] };
}
