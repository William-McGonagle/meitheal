import { describe, expect, it } from 'vitest';
import {
  advance,
  createRunState,
  expr,
  MAX_MAP_ITEMS,
  MAX_PARALLEL_FANOUT,
  MAX_WAIT_MS,
  validateWorkflowIR,
  WorkflowAuthoringError,
  canonicalizeWorkflow,
} from '../src/index.js';
import { def, ir } from './helpers.js';

describe('limits and extra validation', () => {
  it('rejects wait duration above MAX_WAIT_MS at canonicalize', () => {
    expect(() =>
      canonicalizeWorkflow(
        def({
          entry: 'w',
          steps: {
            w: { kind: 'wait', durationMs: MAX_WAIT_MS + 1, next: 'done' },
            done: { kind: 'succeed' },
          },
        }),
      ),
    ).toThrow(WorkflowAuthoringError);
  });

  it('rejects parallel fan-out above MAX_PARALLEL_FANOUT', () => {
    const branches = Array.from({ length: MAX_PARALLEL_FANOUT + 1 }, (_, i) => `b${i}`);
    const steps: Record<
      string,
      | { kind: 'succeed' }
      | {
          kind: 'parallel';
          branches: string[];
          join: 'all';
          next: string;
        }
    > = {
      p: { kind: 'parallel', branches, join: 'all', next: 'done' },
      done: { kind: 'succeed' },
    };
    for (const b of branches) steps[b] = { kind: 'succeed' };
    expect(() => canonicalizeWorkflow(def({ entry: 'p', steps }))).toThrow(/parallel/);
  });

  it('rejects map body above MAX_MAP_ITEMS at canonicalize', () => {
    const body = Array.from({ length: MAX_MAP_ITEMS + 1 }, (_, i) => `b${i}`);
    const steps: Record<string, unknown> = {
      m: {
        kind: 'map',
        items: expr.array(expr.lit(1)),
        itemVar: 'item',
        body,
        next: 'done',
      },
      done: { kind: 'succeed' },
    };
    for (const b of body) {
      steps[b] = { kind: 'setVariable', variable: 'x', value: expr.lit(1) };
    }
    expect(() => canonicalizeWorkflow(def({ entry: 'm', steps: steps as never }))).toThrow(/map/);
  });

  it('rejects invalid retry maxAttempts', () => {
    expect(() =>
      canonicalizeWorkflow(
        def({
          entry: 'c',
          steps: {
            c: {
              kind: 'invoke',
              functionId: 'crm.fn',
              versionRange: '^1.0.0',
              input: expr.object({}),
              retry: {
                maxAttempts: 0,
                backoff: { strategy: 'fixed', delayMs: 1 },
                retryableCodes: ['INTERNAL'],
              },
              next: 'done',
            },
            done: { kind: 'succeed' },
          },
        }),
      ),
    ).toThrow(/maxAttempts/);
  });

  it('rejects unknown retryable error code', () => {
    expect(() =>
      canonicalizeWorkflow(
        def({
          entry: 'c',
          steps: {
            c: {
              kind: 'invoke',
              functionId: 'crm.fn',
              versionRange: '^1.0.0',
              input: expr.object({}),
              retry: {
                maxAttempts: 2,
                backoff: { strategy: 'fixed', delayMs: 1 },
                retryableCodes: ['NOT_A_CODE' as 'INTERNAL'],
              },
              next: 'done',
            },
            done: { kind: 'succeed' },
          },
        }),
      ),
    ).toThrow(/error code/);
  });

  it('empty map completes immediately', () => {
    const workflow = ir({
      entry: 'm',
      steps: {
        m: {
          kind: 'map',
          items: expr.ref('input.items'),
          itemVar: 'item',
          body: ['body'],
          next: 'done',
        },
        body: { kind: 'setVariable', variable: 'x', value: expr.lit(1) },
        done: { kind: 'succeed', output: expr.lit('empty') },
      },
    });
    const r = advance(
      workflow,
      createRunState(workflow, { items: [] }),
      { type: 'start', id: 's', input: { items: [] } },
      0,
    );
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toBe('empty');
  });

  it('map rejects non-array items at runtime', () => {
    const workflow = ir({
      entry: 'm',
      steps: {
        m: {
          kind: 'map',
          items: expr.ref('input.items'),
          itemVar: 'item',
          body: ['body'],
          next: 'done',
        },
        body: { kind: 'setVariable', variable: 'x', value: expr.lit(1) },
        done: { kind: 'succeed' },
      },
    });
    const r = advance(
      workflow,
      createRunState(workflow, { items: 'nope' }),
      { type: 'start', id: 's', input: { items: 'nope' } },
      0,
    );
    expect(r.state.status).toBe('failed');
  });

  it('waitForEvent ignores mismatched correlation', () => {
    const workflow = ir({
      entry: 'w',
      steps: {
        w: {
          kind: 'waitForEvent',
          eventContractId: 'crm.approved',
          versionRange: '^1.0.0',
          correlation: expr.object({ id: expr.lit('want') }),
          timeoutMs: 5000,
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    let r = advance(workflow, createRunState(workflow), { type: 'start', id: 's' }, 0);
    const before = r.state.historyCursor;
    r = advance(
      workflow,
      r.state,
      {
        type: 'eventReceived',
        id: 'e1',
        stepId: 'w',
        eventContractId: 'crm.approved',
        payload: { id: 'other' },
      },
      0,
    );
    expect(r.state.status).toBe('waiting');
    expect(r.state.historyCursor).toBeGreaterThan(before);
  });

  it('onError fail forces failure', () => {
    const workflow = ir({
      entry: 'c',
      steps: {
        c: {
          kind: 'invoke',
          functionId: 'crm.fn',
          versionRange: '^1.0.0',
          input: expr.object({}),
          onError: { action: 'fail' },
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    let r = advance(workflow, createRunState(workflow), { type: 'start', id: 's' }, 0);
    r = advance(
      workflow,
      r.state,
      {
        type: 'stepFailed',
        id: 'f',
        stepId: 'c',
        error: { code: 'INTERNAL', message: 'x', retryable: false },
      },
      0,
    );
    expect(r.state.status).toBe('failed');
  });

  it('non-retryable error does not schedule retry', () => {
    const workflow = ir({
      entry: 'c',
      steps: {
        c: {
          kind: 'invoke',
          functionId: 'crm.fn',
          versionRange: '^1.0.0',
          input: expr.object({}),
          retry: {
            maxAttempts: 3,
            backoff: { strategy: 'fixed', delayMs: 100 },
            retryableCodes: ['RESOURCE_EXHAUSTED'],
          },
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    let r = advance(workflow, createRunState(workflow), { type: 'start', id: 's' }, 0);
    r = advance(
      workflow,
      r.state,
      {
        type: 'stepFailed',
        id: 'f',
        stepId: 'c',
        error: { code: 'VALIDATION_FAILED', message: 'bad', retryable: false },
      },
      0,
    );
    expect(r.state.status).toBe('failed');
    expect(r.effects.every((e) => e.type !== 'scheduleTimer')).toBe(true);
  });

  it('terminal run ignores further start', () => {
    const workflow = ir({
      entry: 'done',
      steps: { done: { kind: 'succeed', output: expr.lit(1) } },
    });
    let r = advance(workflow, createRunState(workflow), { type: 'start', id: 's1' }, 0);
    expect(r.state.status).toBe('succeeded');
    r = advance(workflow, r.state, { type: 'start', id: 's2' }, 0);
    expect(r.state.status).toBe('succeeded');
    expect(r.effects).toEqual([]);
  });

  it('validate reports MISSING_TERMINAL for dangling setVariable', () => {
    const workflow = ir({
      entry: 'a',
      steps: {
        a: { kind: 'setVariable', variable: 'x', value: expr.lit(1) },
      },
    });
    expect(
      validateWorkflowIR(workflow).diagnostics.some((d) => d.code === 'MISSING_TERMINAL'),
    ).toBe(true);
  });

  it('event trigger is preserved in IR', () => {
    const workflow = ir({
      triggers: [
        {
          kind: 'event',
          eventContractId: 'crm.created',
          versionRange: '^2.0.0',
        },
      ],
      entry: 'done',
      steps: { done: { kind: 'succeed' } },
    });
    expect(workflow.triggers[0]).toEqual({
      kind: 'event',
      eventContractId: 'crm.created',
      versionRange: '^2.0.0',
    });
  });

  it('wait until-timestamp path', () => {
    const workflow = ir({
      entry: 'w',
      steps: {
        w: { kind: 'wait', until: expr.lit(5000), next: 'done' },
        done: { kind: 'succeed', output: expr.lit('t') },
      },
    });
    let r = advance(workflow, createRunState(workflow), { type: 'start', id: 's' }, 0);
    expect(r.effects).toContainEqual({ type: 'scheduleTimer', stepId: 'w', at: 5000 });
    r = advance(workflow, r.state, { type: 'timerFired', id: 't', stepId: 'w' }, 5000);
    expect(r.state.result).toBe('t');
  });

  it('branch without else fails when no case matches', () => {
    const workflow = ir({
      entry: 'b',
      steps: {
        b: {
          kind: 'branch',
          cases: [{ condition: expr.eq(expr.lit(1), expr.lit(2)), goto: 'done' }],
        },
        done: { kind: 'succeed' },
      },
    });
    const r = advance(workflow, createRunState(workflow), { type: 'start', id: 's' }, 0);
    expect(r.state.status).toBe('failed');
  });

  it('lte and gte work', () => {
    const workflow = ir({
      entry: 'b',
      steps: {
        b: {
          kind: 'branch',
          cases: [
            {
              condition: expr.and(
                expr.lte(expr.lit(1), expr.lit(1)),
                expr.gte(expr.lit(2), expr.lit(2)),
              ),
              goto: 'done',
            },
          ],
          else: 'fail_step',
        },
        done: { kind: 'succeed', output: expr.lit('ok') },
        fail_step: { kind: 'fail', message: 'no' },
      },
    });
    const r = advance(workflow, createRunState(workflow), { type: 'start', id: 's' }, 0);
    expect(r.state.result).toBe('ok');
  });

  it('inputSchemaRef round-trips', () => {
    const workflow = ir({
      inputSchemaRef: { id: 'crm.followup-input', versionRange: '^1.0.0' },
      entry: 'done',
      steps: { done: { kind: 'succeed' } },
    });
    expect(workflow.inputSchemaRef).toEqual({
      id: 'crm.followup-input',
      versionRange: '^1.0.0',
    });
  });

  it('spurious timerFired on non-waiting step is ignored', () => {
    const workflow = ir({
      entry: 'done',
      steps: { done: { kind: 'succeed' } },
    });
    let r = advance(workflow, createRunState(workflow), { type: 'start', id: 's' }, 0);
    r = advance(workflow, r.state, { type: 'timerFired', id: 't', stepId: 'done' }, 0);
    expect(r.state.status).toBe('succeeded');
    expect(r.effects).toEqual([]);
  });
});
