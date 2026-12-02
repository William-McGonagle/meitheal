import {
  canonicalizeWorkflow,
  defineWorkflow,
  type StepDef,
  type WorkflowDefinitionInput,
} from '../src/index.js';

export function minimalSteps(extra: Record<string, StepDef> = {}): Record<string, StepDef> {
  return {
    done: { kind: 'succeed', output: { op: 'lit', value: 'ok' } },
    ...extra,
  };
}

export function def(
  partial: Partial<WorkflowDefinitionInput> & { steps: Record<string, StepDef> },
) {
  return defineWorkflow({
    id: partial.id ?? 'crm.test-workflow',
    version: partial.version ?? '1.0.0',
    triggers: partial.triggers ?? [{ kind: 'manual' }],
    entry: partial.entry ?? Object.keys(partial.steps)[0]!,
    steps: partial.steps,
    ...(partial.inputSchemaRef ? { inputSchemaRef: partial.inputSchemaRef } : {}),
  });
}

export function ir(partial: Partial<WorkflowDefinitionInput> & { steps: Record<string, StepDef> }) {
  return canonicalizeWorkflow(def(partial));
}
