import {
  MAX_EXPR_DEPTH,
  MAX_EXPR_NODES,
  MAX_MAP_ITEMS,
  MAX_PARALLEL_FANOUT,
  MAX_STEPS,
  MAX_VARIABLES,
  MAX_WAIT_MS,
} from './limits.js';
import {
  collectExprRefs,
  countExprNodes,
  measureExprDepth,
  parsePath,
  type Expr,
} from './expression.js';
import { workflowIrSchema } from './ir-schema.js';
import type { StepIR, ValidationResult, WorkflowDiagnostic, WorkflowIR } from './types.js';

function diag(
  code: string,
  path: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): WorkflowDiagnostic {
  return { code, path, message, severity };
}

function stepMap(ir: WorkflowIR): Map<string, StepIR> {
  const m = new Map<string, StepIR>();
  for (const s of ir.steps) m.set(s.id, s);
  return m;
}

function outgoing(step: StepIR): string[] {
  switch (step.kind) {
    case 'invoke':
    case 'emit':
    case 'wait':
    case 'waitForEvent':
    case 'approve':
    case 'setVariable': {
      const targets: string[] = [];
      if (step.next) targets.push(step.next);
      if ((step.kind === 'invoke' || step.kind === 'emit') && step.compensate) {
        targets.push(step.compensate);
      }
      if (step.kind === 'approve' && step.onDeny?.action === 'goto') {
        targets.push(step.onDeny.stepId);
      }
      return targets;
    }
    case 'branch': {
      const targets = step.cases.map((c) => c.goto);
      if (step.else) targets.push(step.else);
      return targets;
    }
    case 'parallel': {
      const targets = [...step.branches];
      if (step.next) targets.push(step.next);
      return targets;
    }
    case 'map': {
      const targets = [...step.body];
      if (step.next) targets.push(step.next);
      return targets;
    }
    case 'fail':
    case 'succeed':
      return [];
  }
}

function collectExprs(step: StepIR): Array<{ path: string; expr: Expr }> {
  const out: Array<{ path: string; expr: Expr }> = [];
  const base = `steps.${step.id}`;
  if (step.idempotencyKey) out.push({ path: `${base}.idempotencyKey`, expr: step.idempotencyKey });
  switch (step.kind) {
    case 'invoke':
      out.push({ path: `${base}.input`, expr: step.input });
      break;
    case 'emit':
      out.push({ path: `${base}.payload`, expr: step.payload });
      break;
    case 'wait':
      if (step.until) out.push({ path: `${base}.until`, expr: step.until });
      break;
    case 'waitForEvent':
      out.push({ path: `${base}.correlation`, expr: step.correlation });
      break;
    case 'approve':
      if (step.message) out.push({ path: `${base}.message`, expr: step.message });
      break;
    case 'branch':
      for (let i = 0; i < step.cases.length; i++) {
        out.push({ path: `${base}.cases[${i}].condition`, expr: step.cases[i]!.condition });
      }
      break;
    case 'map':
      out.push({ path: `${base}.items`, expr: step.items });
      break;
    case 'setVariable':
      out.push({ path: `${base}.value`, expr: step.value });
      break;
    case 'succeed':
      if (step.output) out.push({ path: `${base}.output`, expr: step.output });
      break;
    default:
      break;
  }
  return out;
}

/**
 * Validate WorkflowIR and return ALL structured diagnostics (does not throw).
 */
export function validateWorkflowIR(input: unknown): ValidationResult {
  const diagnostics: WorkflowDiagnostic[] = [];

  const shape = workflowIrSchema.safeParse(input);
  if (!shape.success) {
    for (const issue of shape.error.issues) {
      diagnostics.push(
        diag(
          'IR_SHAPE_INVALID',
          issue.path.length ? issue.path.join('.') : 'workflow',
          issue.message,
        ),
      );
    }
    // Continue with best-effort if we somehow have a partial object; otherwise stop.
    if (!input || typeof input !== 'object') {
      return { ok: false, diagnostics };
    }
  }

  const ir = (shape.success ? shape.data : input) as WorkflowIR;
  if (!ir.steps || !Array.isArray(ir.steps)) {
    return { ok: false, diagnostics };
  }

  if (ir.steps.length > MAX_STEPS) {
    diagnostics.push(diag('TOO_MANY_STEPS', 'steps', `exceeds ${MAX_STEPS} steps`));
  }

  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const step of ir.steps) {
    if (ids.has(step.id)) duplicates.add(step.id);
    ids.add(step.id);
  }
  for (const id of duplicates) {
    diagnostics.push(diag('DUPLICATE_STEP_ID', `steps.${id}`, `duplicate step id "${id}"`));
  }

  if (!ids.has(ir.entry)) {
    diagnostics.push(diag('UNKNOWN_ENTRY', 'entry', `entry step "${ir.entry}" is not declared`));
  }

  const steps = stepMap(ir);
  const declaredVars = new Set<string>();

  // First pass: collect setVariable declarations
  for (const step of ir.steps) {
    if (step.kind === 'setVariable') declaredVars.add(step.variable);
    if (step.kind === 'map') {
      declaredVars.add(step.itemVar);
      if (step.indexVar) declaredVars.add(step.indexVar);
    }
  }
  if (declaredVars.size > MAX_VARIABLES) {
    diagnostics.push(diag('TOO_MANY_VARIABLES', 'steps', `exceeds ${MAX_VARIABLES} variables`));
  }

  // Reference checks + expression limits
  for (const step of ir.steps) {
    const path = `steps.${step.id}`;

    // Unsupported kind already rejected by zod; double-check closed set
    const kinds = new Set([
      'invoke',
      'emit',
      'wait',
      'waitForEvent',
      'approve',
      'branch',
      'parallel',
      'map',
      'setVariable',
      'fail',
      'succeed',
    ]);
    if (!kinds.has(step.kind)) {
      diagnostics.push(
        diag('UNSUPPORTED_KIND', path, `unsupported step kind "${String(step.kind)}"`),
      );
    }

    if (
      (step.kind === 'invoke' || step.kind === 'emit') &&
      step.compensate &&
      !ids.has(step.compensate)
    ) {
      diagnostics.push(
        diag(
          'UNKNOWN_STEP_REF',
          `${path}.compensate`,
          `compensate references unknown step "${step.compensate}"`,
        ),
      );
    }
    if (step.kind === 'approve' && step.onDeny?.action === 'goto' && !ids.has(step.onDeny.stepId)) {
      diagnostics.push(
        diag(
          'UNKNOWN_STEP_REF',
          `${path}.onDeny`,
          `onDeny.goto references unknown step "${step.onDeny.stepId}"`,
        ),
      );
    }

    for (const target of outgoing(step)) {
      if (!ids.has(target)) {
        diagnostics.push(diag('UNKNOWN_STEP_REF', path, `references unknown step "${target}"`));
      }
    }

    if (step.onError?.action === 'goto' && !ids.has(step.onError.stepId)) {
      diagnostics.push(
        diag(
          'UNKNOWN_STEP_REF',
          `${path}.onError`,
          `onError.goto references unknown step "${step.onError.stepId}"`,
        ),
      );
    }
    if (step.onError?.action === 'continue' && step.onError.next && !ids.has(step.onError.next)) {
      diagnostics.push(
        diag(
          'UNKNOWN_STEP_REF',
          `${path}.onError`,
          `onError.continue references unknown step "${step.onError.next}"`,
        ),
      );
    }

    if (step.kind === 'wait') {
      if (step.durationMs === undefined && step.until === undefined) {
        diagnostics.push(diag('INVALID_WAIT', path, 'wait requires durationMs or until'));
      }
      if (step.durationMs !== undefined && step.until !== undefined) {
        diagnostics.push(diag('INVALID_WAIT', path, 'wait cannot have both durationMs and until'));
      }
      if (step.durationMs !== undefined && (step.durationMs < 0 || step.durationMs > MAX_WAIT_MS)) {
        diagnostics.push(diag('INVALID_TIMEOUT', `${path}.durationMs`, `durationMs out of bounds`));
      }
    }

    if (step.kind === 'parallel' && step.branches.length > MAX_PARALLEL_FANOUT) {
      diagnostics.push(diag('PARALLEL_FANOUT', path, `exceeds ${MAX_PARALLEL_FANOUT} branches`));
    }
    if (step.kind === 'map' && step.body.length > MAX_MAP_ITEMS) {
      diagnostics.push(diag('MAP_TOO_LARGE', path, `body exceeds ${MAX_MAP_ITEMS}`));
    }

    if (step.retry) {
      if (step.retry.maxAttempts < 1) {
        diagnostics.push(diag('INVALID_RETRY', `${path}.retry`, 'maxAttempts must be ≥ 1'));
      }
    }

    for (const { path: epath, expr } of collectExprs(step)) {
      const depth = measureExprDepth(expr);
      if (depth > MAX_EXPR_DEPTH) {
        diagnostics.push(
          diag('EXPR_TOO_DEEP', epath, `expression exceeds depth ${MAX_EXPR_DEPTH}`),
        );
      }
      const nodes = countExprNodes(expr);
      if (nodes > MAX_EXPR_NODES) {
        diagnostics.push(
          diag('EXPR_TOO_LARGE', epath, `expression exceeds ${MAX_EXPR_NODES} nodes`),
        );
      }
      const refs = collectExprRefs(expr);
      for (const err of refs.pathErrors) {
        diagnostics.push(diag('INVALID_PATH', epath, err));
      }
      for (const sid of refs.stepIds) {
        if (!ids.has(sid)) {
          diagnostics.push(
            diag('UNKNOWN_STEP_REF', epath, `expression references unknown step "${sid}"`),
          );
        }
      }
      for (const v of refs.varNames) {
        if (!declaredVars.has(v)) {
          diagnostics.push(
            diag('UNDECLARED_VARIABLE', epath, `expression references undeclared variable "${v}"`),
          );
        }
      }
      // Hostile: reject ref paths that look like code
      if (expr.op === 'ref') {
        const p = parsePath(expr.path);
        if (!p.ok) {
          diagnostics.push(diag('INVALID_PATH', epath, p.message));
        }
      }
    }
  }

  // Reachability from entry
  const reachable = new Set<string>();
  if (ids.has(ir.entry)) {
    const queue = [ir.entry];
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (reachable.has(id)) continue;
      reachable.add(id);
      const step = steps.get(id);
      if (!step) continue;
      for (const t of outgoing(step)) {
        if (!reachable.has(t)) queue.push(t);
      }
      if (step.onError?.action === 'goto') queue.push(step.onError.stepId);
      if (step.onError?.action === 'continue' && step.onError.next) {
        queue.push(step.onError.next);
      }
    }
  }

  for (const step of ir.steps) {
    if (!reachable.has(step.id)) {
      diagnostics.push(
        diag('UNREACHABLE_STEP', `steps.${step.id}`, `step "${step.id}" is unreachable from entry`),
      );
    }
  }

  // Cycle detection (CFG). Map body edges are treated as structural children, not back-edges
  // that allow free loops: any cycle in the directed graph of next/goto/branch/parallel/map
  // references is rejected. Iteration is only the interpreter's bounded map over items.
  const adj = new Map<string, string[]>();
  for (const step of ir.steps) {
    adj.set(step.id, outgoing(step));
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const cycleNodes = new Set<string>();

  const dfs = (id: string, stack: string[]): void => {
    if (visiting.has(id)) {
      const idx = stack.indexOf(id);
      for (const n of stack.slice(idx >= 0 ? idx : 0)) cycleNodes.add(n);
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    stack.push(id);
    for (const t of adj.get(id) ?? []) {
      if (ids.has(t)) dfs(t, stack);
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
  };

  if (ids.has(ir.entry)) dfs(ir.entry, []);
  for (const id of cycleNodes) {
    diagnostics.push(
      diag(
        'UNBOUNDED_CYCLE',
        `steps.${id}`,
        `control-flow cycle involving "${id}" is not allowed; use bounded map for iteration`,
      ),
    );
  }

  // Steps that are only parallel/map children may omit `next` (parent continues after join).
  const childOnly = new Set<string>();
  for (const step of ir.steps) {
    if (step.kind === 'parallel') {
      for (const b of step.branches) childOnly.add(b);
    }
    if (step.kind === 'map') {
      for (const b of step.body) childOnly.add(b);
    }
  }

  for (const step of ir.steps) {
    if (!reachable.has(step.id)) continue;
    if (step.kind === 'succeed' || step.kind === 'fail') continue;
    if (step.kind === 'branch') {
      if (step.cases.length === 0) {
        diagnostics.push(diag('MISSING_TERMINAL', `steps.${step.id}`, 'branch has no cases'));
      }
      continue;
    }
    // parallel/map may omit next (implicit end after join / empty map)
    if (step.kind === 'parallel' || step.kind === 'map') continue;
    const outs = outgoing(step).filter((t) => t !== step.id);
    if (outs.length === 0 && !childOnly.has(step.id)) {
      diagnostics.push(
        diag(
          'MISSING_TERMINAL',
          `steps.${step.id}`,
          `non-terminal step "${step.id}" has no next and cannot complete the workflow`,
        ),
      );
    }
  }

  // At least one succeed or fail must be reachable
  let hasTerminal = false;
  for (const id of reachable) {
    const s = steps.get(id);
    if (s && (s.kind === 'succeed' || s.kind === 'fail')) {
      hasTerminal = true;
      break;
    }
  }
  // Also: a step with no next that is the last sequential node counts as incomplete unless terminal
  if (!hasTerminal && reachable.size > 0) {
    diagnostics.push(
      diag('MISSING_TERMINAL', 'workflow', 'no succeed/fail terminal step is reachable from entry'),
    );
  }

  const errors = diagnostics.filter((d) => d.severity === 'error');
  return { ok: errors.length === 0, diagnostics };
}
