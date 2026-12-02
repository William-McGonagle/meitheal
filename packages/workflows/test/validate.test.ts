import { describe, expect, it } from 'vitest';
import {
  canonicalizeWorkflow,
  expr,
  MAX_EXPR_DEPTH,
  MAX_EXPR_NODES,
  MAX_STEPS,
  validateWorkflowIR,
  type WorkflowIR,
} from '../src/index.js';
import { def, ir } from './helpers.js';

function codes(irObj: unknown): string[] {
  return validateWorkflowIR(irObj).diagnostics.map((d) => d.code);
}

describe('validateWorkflowIR', () => {
  it('accepts a valid linear workflow', () => {
    const canonical = ir({
      entry: 'a',
      steps: {
        a: { kind: 'setVariable', variable: 'x', value: expr.lit(1), next: 'done' },
        done: { kind: 'succeed' },
      },
    });
    const result = validateWorkflowIR(canonical);
    expect(result.ok).toBe(true);
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toHaveLength(0);
  });

  it('reports DUPLICATE_STEP_ID', () => {
    const canonical = ir({
      entry: 'a',
      steps: { a: { kind: 'succeed' } },
    });
    const mutated = {
      ...canonical,
      steps: [canonical.steps[0], { ...canonical.steps[0] }],
    };
    expect(codes(mutated)).toContain('DUPLICATE_STEP_ID');
  });

  it('reports UNKNOWN_ENTRY', () => {
    const canonical = ir({ entry: 'done', steps: { done: { kind: 'succeed' } } });
    expect(codes({ ...canonical, entry: 'nope' })).toContain('UNKNOWN_ENTRY');
  });

  it('reports UNKNOWN_STEP_REF for next', () => {
    const canonical = ir({
      entry: 'a',
      steps: {
        a: { kind: 'setVariable', variable: 'x', value: expr.lit(1), next: 'done' },
        done: { kind: 'succeed' },
      },
    });
    const steps = canonical.steps.map((s) => (s.id === 'a' ? { ...s, next: 'ghost' } : s));
    expect(codes({ ...canonical, steps })).toContain('UNKNOWN_STEP_REF');
  });

  it('reports UNREACHABLE_STEP', () => {
    const canonical = ir({
      entry: 'done',
      steps: {
        done: { kind: 'succeed' },
        orphan: { kind: 'setVariable', variable: 'x', value: expr.lit(1), next: 'done' },
      },
    });
    expect(codes(canonical)).toContain('UNREACHABLE_STEP');
  });

  it('reports UNBOUNDED_CYCLE for CFG cycles', () => {
    const canonical = ir({
      entry: 'a',
      steps: {
        a: { kind: 'setVariable', variable: 'x', value: expr.lit(1), next: 'b' },
        b: { kind: 'setVariable', variable: 'y', value: expr.lit(2), next: 'a' },
        done: { kind: 'succeed' },
      },
    });
    expect(codes(canonical)).toContain('UNBOUNDED_CYCLE');
  });

  it('reports MISSING_TERMINAL when no succeed/fail reachable', () => {
    const canonical = ir({
      entry: 'a',
      steps: {
        a: { kind: 'setVariable', variable: 'x', value: expr.lit(1), next: 'b' },
        b: { kind: 'setVariable', variable: 'y', value: expr.lit(2) },
      },
    });
    expect(codes(canonical)).toContain('MISSING_TERMINAL');
  });

  it('reports UNDECLARED_VARIABLE', () => {
    const canonical = ir({
      entry: 'a',
      steps: {
        a: {
          kind: 'setVariable',
          variable: 'x',
          value: expr.ref('vars.never_declared'),
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    expect(codes(canonical)).toContain('UNDECLARED_VARIABLE');
  });

  it('reports INVALID_PATH for hostile path', () => {
    const canonical = ir({
      entry: 'a',
      steps: {
        a: {
          kind: 'setVariable',
          variable: 'x',
          value: expr.ref('input/../etc'),
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    expect(codes(canonical)).toContain('INVALID_PATH');
  });

  it('reports EXPR_TOO_DEEP at boundary', () => {
    let e = expr.lit(1);
    for (let i = 0; i < MAX_EXPR_DEPTH + 2; i++) {
      e = expr.not(e);
    }
    const canonical = ir({
      entry: 'a',
      steps: {
        a: { kind: 'setVariable', variable: 'x', value: e, next: 'done' },
        done: { kind: 'succeed' },
      },
    });
    expect(codes(canonical)).toContain('EXPR_TOO_DEEP');
  });

  it('reports EXPR_TOO_LARGE at boundary', () => {
    const args = Array.from({ length: MAX_EXPR_NODES }, () => expr.lit(true));
    const e = expr.and(...args);
    const canonical = ir({
      entry: 'a',
      steps: {
        a: {
          kind: 'branch',
          cases: [{ condition: e, goto: 'done' }],
          else: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    expect(codes(canonical)).toContain('EXPR_TOO_LARGE');
  });

  it('reports IR_SHAPE_INVALID for bad shape', () => {
    expect(codes({ not: 'a workflow' })).toContain('IR_SHAPE_INVALID');
  });

  it('reports INVALID_WAIT when both duration and until set', () => {
    const base = ir({
      entry: 'w',
      steps: {
        w: { kind: 'wait', durationMs: 1000, next: 'done' },
        done: { kind: 'succeed' },
      },
    });
    const steps = base.steps.map((s) => (s.kind === 'wait' ? { ...s, until: expr.lit(999) } : s));
    expect(codes({ ...base, steps })).toContain('INVALID_WAIT');
  });

  it('reports UNKNOWN_STEP_REF for onError.goto', () => {
    const canonical = ir({
      entry: 'a',
      steps: {
        a: {
          kind: 'invoke',
          functionId: 'crm.fn',
          versionRange: '^1.0.0',
          input: expr.object({}),
          onError: { action: 'goto', stepId: 'ghost' },
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    expect(codes(canonical)).toContain('UNKNOWN_STEP_REF');
  });

  it('rejects too many steps at define time', () => {
    const steps: Record<string, { kind: 'succeed' }> = {};
    for (let i = 0; i < MAX_STEPS + 1; i++) {
      steps[`s${i}`] = { kind: 'succeed' };
    }
    expect(() =>
      def({
        entry: 's0',
        steps,
      }),
    ).toThrow(new RegExp(String(MAX_STEPS)));
  });

  it('allows bounded map without CFG cycle', () => {
    const canonical = ir({
      entry: 'm',
      steps: {
        m: {
          kind: 'map',
          items: expr.ref('input.items'),
          itemVar: 'item',
          body: ['body_step'],
          next: 'done',
        },
        body_step: {
          kind: 'setVariable',
          variable: 'last',
          value: expr.ref('vars.item'),
        },
        done: { kind: 'succeed' },
      },
    });
    const result = validateWorkflowIR(canonical);
    expect(result.diagnostics.some((d) => d.code === 'UNBOUNDED_CYCLE')).toBe(false);
    expect(result.ok).toBe(true);
  });

  it('returns all diagnostics together', () => {
    const bad: WorkflowIR = {
      id: 'crm.x',
      version: '1.0.0',
      triggers: [{ kind: 'manual' }],
      entry: 'missing',
      steps: [
        {
          id: 'orphan',
          kind: 'setVariable',
          variable: 'x',
          value: expr.ref('vars.nope'),
          next: 'ghost',
        },
      ],
    };
    const result = validateWorkflowIR(bad);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.length).toBeGreaterThan(1);
  });

  it('canonicalize + validate round-trip for schedule trigger', () => {
    const canonical = canonicalizeWorkflow(
      def({
        triggers: [{ kind: 'schedule', cron: '0 9 * * *', timezone: 'UTC' }],
        entry: 'done',
        steps: { done: { kind: 'succeed' } },
      }),
    );
    expect(validateWorkflowIR(canonical).ok).toBe(true);
  });
});
