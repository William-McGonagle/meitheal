import { canonicalize, type JsonValue } from '@meitheal/contracts';
import { describe, expect, it } from 'vitest';
import {
  advance,
  createRunState,
  expr,
  snapshotRunState,
  TestClock,
  validateWorkflowIR,
  type WorkflowEffect,
  type WorkflowEvent,
  type WorkflowIR,
  type WorkflowRunState,
} from '../src/index.js';
import { ir } from './helpers.js';

function start(workflow: WorkflowIR, input: JsonValue = {}, now = 0) {
  const state = createRunState(workflow, input);
  return advance(workflow, state, { type: 'start', id: 'evt_start', input }, now);
}

function driveToIdle(
  workflow: WorkflowIR,
  state: WorkflowRunState,
  effects: readonly WorkflowEffect[],
  clock: TestClock,
  handlers?: {
    invoke?: (e: Extract<WorkflowEffect, { type: 'invokeFunction' }>) => unknown;
    emit?: (e: Extract<WorkflowEffect, { type: 'emitEvent' }>) => void;
  },
): WorkflowRunState {
  let s = state;
  const pending = [...effects];
  let n = 0;
  while (pending.length > 0 && n++ < 100) {
    const effect = pending.shift()!;
    if (effect.type === 'invokeFunction') {
      const output = handlers?.invoke?.(effect) ?? { ok: true };
      const r = advance(
        workflow,
        s,
        {
          type: 'stepSucceeded',
          id: `evt_inv_${effect.stepId}_${n}`,
          stepId: effect.stepId,
          output: output as never,
        },
        clock.now(),
      );
      s = r.state;
      pending.push(...r.effects);
    } else if (effect.type === 'emitEvent') {
      handlers?.emit?.(effect);
      const r = advance(
        workflow,
        s,
        {
          type: 'stepSucceeded',
          id: `evt_emit_${effect.stepId}_${n}`,
          stepId: effect.stepId,
        },
        clock.now(),
      );
      s = r.state;
      pending.push(...r.effects);
    } else if (effect.type === 'scheduleTimer') {
      // leave waiting; caller advances clock
      break;
    } else if (effect.type === 'awaitEvent') {
      break;
    } else if (effect.type === 'complete' || effect.type === 'fail') {
      break;
    }
  }
  return s;
}

describe('interpreter advance()', () => {
  it('happy path: setVariable → succeed', () => {
    const workflow = ir({
      entry: 'set_x',
      steps: {
        set_x: { kind: 'setVariable', variable: 'x', value: expr.lit(42), next: 'done' },
        done: { kind: 'succeed', output: expr.ref('vars.x') },
      },
    });
    expect(validateWorkflowIR(workflow).ok).toBe(true);
    const r = start(workflow);
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toBe(42);
    expect(r.effects.some((e) => e.type === 'complete')).toBe(true);
  });

  it('branch takes matching case', () => {
    const workflow = ir({
      entry: 'br',
      steps: {
        br: {
          kind: 'branch',
          cases: [{ condition: expr.eq(expr.ref('input.flag'), expr.lit(true)), goto: 'yes' }],
          else: 'no',
        },
        yes: { kind: 'succeed', output: expr.lit('yes') },
        no: { kind: 'succeed', output: expr.lit('no') },
      },
    });
    const yes = start(workflow, { flag: true });
    expect(yes.state.result).toBe('yes');
    const no = start(workflow, { flag: false });
    expect(no.state.result).toBe('no');
  });

  it('parallel join=all waits for all sync branches', () => {
    const workflow = ir({
      entry: 'p',
      steps: {
        p: {
          kind: 'parallel',
          branches: ['a', 'b'],
          join: 'all',
          next: 'done',
        },
        a: { kind: 'setVariable', variable: 'a', value: expr.lit(1) },
        b: { kind: 'setVariable', variable: 'b', value: expr.lit(2) },
        done: {
          kind: 'succeed',
          output: expr.object({ a: expr.ref('vars.a'), b: expr.ref('vars.b') }),
        },
      },
    });
    const r = start(workflow);
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toEqual({ a: 1, b: 2 });
  });

  it('parallel join=any completes when first succeeds', () => {
    const workflow = ir({
      entry: 'p',
      steps: {
        p: {
          kind: 'parallel',
          branches: ['a', 'b'],
          join: 'any',
          next: 'done',
        },
        a: { kind: 'setVariable', variable: 'a', value: expr.lit(1) },
        b: { kind: 'setVariable', variable: 'b', value: expr.lit(2) },
        done: { kind: 'succeed', output: expr.lit('done') },
      },
    });
    const r = start(workflow);
    expect(r.state.status).toBe('succeeded');
    expect(r.state.steps.a?.status).toBe('succeeded');
  });

  it('map iterates a bounded array', () => {
    const workflow = ir({
      entry: 'm',
      steps: {
        m: {
          kind: 'map',
          items: expr.ref('input.items'),
          itemVar: 'item',
          indexVar: 'i',
          body: ['add'],
          next: 'done',
        },
        add: {
          kind: 'setVariable',
          variable: 'last',
          value: expr.ref('vars.item'),
        },
        done: { kind: 'succeed', output: expr.ref('vars.last') },
      },
    });
    const r = start(workflow, { items: ['x', 'y', 'z'] });
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toBe('z');
    expect(r.state.steps.m?.output).toEqual(['x', 'y', 'z']);
  });

  it('wait schedules timer and resumes on timerFired', () => {
    const clock = new TestClock(1000);
    const workflow = ir({
      entry: 'w',
      steps: {
        w: { kind: 'wait', durationMs: 5000, next: 'done' },
        done: { kind: 'succeed', output: expr.lit('after') },
      },
    });
    let r = start(workflow, {}, clock.now());
    expect(r.state.status).toBe('waiting');
    expect(r.effects).toContainEqual({
      type: 'scheduleTimer',
      stepId: 'w',
      at: 6000,
    });
    clock.advance(5000);
    r = advance(
      workflow,
      r.state,
      { type: 'timerFired', id: 'evt_timer1', stepId: 'w' },
      clock.now(),
    );
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toBe('after');
  });

  it('waitForEvent succeeds on matching event', () => {
    const clock = new TestClock(0);
    const workflow = ir({
      entry: 'w',
      steps: {
        w: {
          kind: 'waitForEvent',
          eventContractId: 'crm.approved',
          versionRange: '^1.0.0',
          correlation: expr.object({ id: expr.ref('input.id') }),
          timeoutMs: 10_000,
          next: 'done',
        },
        done: { kind: 'succeed', output: expr.ref('steps.w.output.ok') },
      },
    });
    let r = start(workflow, { id: 'c1' }, clock.now());
    expect(r.effects.some((e) => e.type === 'awaitEvent')).toBe(true);
    r = advance(
      workflow,
      r.state,
      {
        type: 'eventReceived',
        id: 'evt_recv1',
        stepId: 'w',
        eventContractId: 'crm.approved',
        payload: { id: 'c1', ok: true },
      },
      clock.now(),
    );
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toBe(true);
  });

  it('waitForEvent times out', () => {
    const clock = new TestClock(0);
    const workflow = ir({
      entry: 'w',
      steps: {
        w: {
          kind: 'waitForEvent',
          eventContractId: 'crm.approved',
          versionRange: '^1.0.0',
          correlation: expr.lit('x'),
          timeoutMs: 1000,
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    let r = start(workflow, {}, clock.now());
    clock.advance(1000);
    r = advance(workflow, r.state, { type: 'timerFired', id: 'evt_to', stepId: 'w' }, clock.now());
    expect(r.state.status).toBe('failed');
    expect(r.state.error?.code).toBe('DEADLINE_EXCEEDED');
  });

  it('retry/backoff schedules deterministic next attempt', () => {
    const clock = new TestClock(0);
    const workflow = ir({
      entry: 'call',
      steps: {
        call: {
          kind: 'invoke',
          functionId: 'crm.flaky',
          versionRange: '^1.0.0',
          input: expr.object({}),
          retry: {
            maxAttempts: 3,
            backoff: { strategy: 'fixed', delayMs: 1000 },
            retryableCodes: ['RESOURCE_EXHAUSTED'],
          },
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    let r = start(workflow, {}, clock.now());
    expect(r.effects[0]?.type).toBe('invokeFunction');
    r = advance(
      workflow,
      r.state,
      {
        type: 'stepFailed',
        id: 'evt_fail1',
        stepId: 'call',
        error: { code: 'RESOURCE_EXHAUSTED', message: 'busy', retryable: true },
      },
      clock.now(),
    );
    expect(r.state.status).toBe('waiting');
    expect(r.effects).toContainEqual({
      type: 'scheduleTimer',
      stepId: 'call',
      at: 1000,
    });
    clock.advance(1000);
    r = advance(
      workflow,
      r.state,
      { type: 'timerFired', id: 'evt_retry', stepId: 'call' },
      clock.now(),
    );
    expect(r.effects[0]?.type).toBe('invokeFunction');
    expect((r.effects[0] as Extract<WorkflowEffect, { type: 'invokeFunction' }>).attempt).toBe(2);
  });

  it('exponential backoff increases deterministically', () => {
    const clock = new TestClock(0);
    const workflow = ir({
      entry: 'call',
      steps: {
        call: {
          kind: 'invoke',
          functionId: 'crm.flaky',
          versionRange: '^1.0.0',
          input: expr.object({}),
          retry: {
            maxAttempts: 4,
            backoff: {
              strategy: 'exponential',
              initialDelayMs: 100,
              maxDelayMs: 10_000,
              multiplier: 2,
            },
            retryableCodes: ['DEADLINE_EXCEEDED'],
          },
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    let r = start(workflow, {}, clock.now());
    const ats: number[] = [];
    for (let i = 0; i < 3; i++) {
      r = advance(
        workflow,
        r.state,
        {
          type: 'stepFailed',
          id: `evt_f${i}`,
          stepId: 'call',
          error: { code: 'DEADLINE_EXCEEDED', message: 't', retryable: true },
        },
        clock.now(),
      );
      const timer = r.effects.find((e) => e.type === 'scheduleTimer') as
        Extract<WorkflowEffect, { type: 'scheduleTimer' }> | undefined;
      expect(timer).toBeDefined();
      ats.push(timer!.at - clock.now());
      clock.set(timer!.at);
      r = advance(
        workflow,
        r.state,
        { type: 'timerFired', id: `evt_t${i}`, stepId: 'call' },
        clock.now(),
      );
    }
    expect(ats[0]).toBe(100);
    expect(ats[1]).toBe(200);
    expect(ats[2]).toBe(400);
  });

  it('onError goto routes to recovery step', () => {
    const clock = new TestClock(0);
    const workflow = ir({
      entry: 'call',
      steps: {
        call: {
          kind: 'invoke',
          functionId: 'crm.fn',
          versionRange: '^1.0.0',
          input: expr.object({}),
          onError: { action: 'goto', stepId: 'recover' },
        },
        recover: { kind: 'succeed', output: expr.lit('recovered') },
      },
    });
    let r = start(workflow, {}, clock.now());
    r = advance(
      workflow,
      r.state,
      {
        type: 'stepFailed',
        id: 'evt_f',
        stepId: 'call',
        error: { code: 'INTERNAL', message: 'boom', retryable: false },
      },
      clock.now(),
    );
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toBe('recovered');
  });

  it('onError continue skips failure', () => {
    const clock = new TestClock(0);
    const workflow = ir({
      entry: 'call',
      steps: {
        call: {
          kind: 'invoke',
          functionId: 'crm.fn',
          versionRange: '^1.0.0',
          input: expr.object({}),
          onError: { action: 'continue', next: 'done' },
        },
        done: { kind: 'succeed', output: expr.lit('ok') },
      },
    });
    let r = start(workflow, {}, clock.now());
    r = advance(
      workflow,
      r.state,
      {
        type: 'stepFailed',
        id: 'evt_f',
        stepId: 'call',
        error: { code: 'INTERNAL', message: 'boom', retryable: false },
      },
      clock.now(),
    );
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toBe('ok');
  });

  it('invoke timeout fires DEADLINE_EXCEEDED', () => {
    const clock = new TestClock(0);
    const workflow = ir({
      entry: 'call',
      steps: {
        call: {
          kind: 'invoke',
          functionId: 'crm.fn',
          versionRange: '^1.0.0',
          input: expr.object({}),
          timeoutMs: 500,
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    let r = start(workflow, {}, clock.now());
    expect(r.effects.some((e) => e.type === 'scheduleTimer' && e.at === 500)).toBe(true);
    clock.advance(500);
    r = advance(
      workflow,
      r.state,
      { type: 'timerFired', id: 'evt_to', stepId: 'call' },
      clock.now(),
    );
    expect(r.state.status).toBe('failed');
    expect(r.state.error?.code).toBe('DEADLINE_EXCEEDED');
  });

  it('cancel marks run cancelled', () => {
    const clock = new TestClock(0);
    const workflow = ir({
      entry: 'w',
      steps: {
        w: { kind: 'wait', durationMs: 99999, next: 'done' },
        done: { kind: 'succeed' },
      },
    });
    let r = start(workflow, {}, clock.now());
    r = advance(
      workflow,
      r.state,
      { type: 'cancel', id: 'evt_cancel', reason: 'user' },
      clock.now(),
    );
    expect(r.state.status).toBe('cancelled');
    expect(r.state.error?.code).toBe('CANCELLED');
  });

  it('duplicate event id is idempotent', () => {
    const workflow = ir({
      entry: 'done',
      steps: { done: { kind: 'succeed', output: expr.lit(1) } },
    });
    const state = createRunState(workflow);
    const e: WorkflowEvent = { type: 'start', id: 'same' };
    const a = advance(workflow, state, e, 0);
    const b = advance(workflow, a.state, e, 0);
    expect(b.state).toEqual(a.state);
    expect(b.effects).toEqual([]);
  });

  it('invoke happy path via host feedback', () => {
    const clock = new TestClock(0);
    const workflow = ir({
      entry: 'call',
      steps: {
        call: {
          kind: 'invoke',
          functionId: 'crm.fn',
          versionRange: '^1.0.0',
          input: expr.object({ n: expr.ref('input.n') }),
          idempotencyKey: expr.concat(expr.lit('k-'), expr.ref('input.n')),
          next: 'done',
        },
        done: { kind: 'succeed', output: expr.ref('steps.call.output') },
      },
    });
    let r = start(workflow, { n: 7 }, clock.now());
    const inv = r.effects.find((e) => e.type === 'invokeFunction') as Extract<
      WorkflowEffect,
      { type: 'invokeFunction' }
    >;
    expect(inv.input).toEqual({ n: 7 });
    expect(inv.idempotencyKey).toBe('k-7');
    r = {
      state: driveToIdle(workflow, r.state, r.effects, clock, {
        invoke: () => ({ doubled: 14 }),
      }),
      effects: [],
    };
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toEqual({ doubled: 14 });
  });

  it('emit produces emitEvent effect', () => {
    const clock = new TestClock(0);
    const workflow = ir({
      entry: 'e',
      steps: {
        e: {
          kind: 'emit',
          eventContractId: 'crm.note',
          versionRange: '^1.0.0',
          payload: expr.object({ t: expr.lit('hi') }),
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    let r = start(workflow, {}, clock.now());
    expect(r.effects[0]).toMatchObject({
      type: 'emitEvent',
      eventContractId: 'crm.note',
      payload: { t: 'hi' },
    });
    r = {
      state: driveToIdle(workflow, r.state, r.effects, clock),
      effects: [],
    };
    expect(r.state.status).toBe('succeeded');
  });

  it('fail step fails the run', () => {
    const workflow = ir({
      entry: 'f',
      steps: {
        f: { kind: 'fail', code: 'VALIDATION_FAILED', message: 'nope' },
      },
    });
    const r = start(workflow);
    expect(r.state.status).toBe('failed');
    expect(r.state.error?.code).toBe('VALIDATION_FAILED');
  });

  it('restore-from-snapshot-at-every-step property', () => {
    const clock = new TestClock(0);
    const workflow = ir({
      entry: 'a',
      steps: {
        a: { kind: 'setVariable', variable: 'x', value: expr.lit(1), next: 'b' },
        b: {
          kind: 'setVariable',
          variable: 'y',
          value: expr.add(expr.ref('vars.x'), expr.lit(2)),
          next: 'c',
        },
        c: { kind: 'wait', durationMs: 100, next: 'd' },
        d: { kind: 'succeed', output: expr.ref('vars.y') },
      },
    });

    // Run once, snapshotting after every advance
    const snapshots: WorkflowRunState[] = [];
    let state = createRunState(workflow, {});
    snapshots.push(snapshotRunState(state));

    let r = advance(workflow, state, { type: 'start', id: 's0' }, clock.now());
    state = r.state;
    snapshots.push(snapshotRunState(state));

    // wait scheduled
    expect(state.status).toBe('waiting');
    clock.advance(100);
    r = advance(workflow, state, { type: 'timerFired', id: 's1', stepId: 'c' }, clock.now());
    state = r.state;
    snapshots.push(snapshotRunState(state));
    expect(state.status).toBe('succeeded');
    expect(state.result).toBe(3);

    const finalCanon = canonicalize(state);

    // From every snapshot, continue with the same remaining events → identical final
    for (let i = 0; i < snapshots.length - 1; i++) {
      const clock2 = new TestClock(i === 0 ? 0 : i < 2 ? 0 : 100);
      let s = snapshotRunState(snapshots[i]!);
      if (i === 0) {
        s = advance(workflow, s, { type: 'start', id: 's0' }, clock2.now()).state;
      }
      if (s.status === 'waiting') {
        clock2.set(100);
        s = advance(workflow, s, { type: 'timerFired', id: 's1', stepId: 'c' }, clock2.now()).state;
      }
      expect(canonicalize(s)).toBe(finalCanon);
    }
  });
});
