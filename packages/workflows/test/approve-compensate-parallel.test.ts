import { describe, expect, it } from 'vitest';
import {
  advance,
  createRunState,
  expr,
  validateWorkflowIR,
  validateWorkflowTypeCompat,
  type WorkflowIR,
} from '../src/index.js';
import { ir } from './helpers.js';

function start(workflow: WorkflowIR, input: unknown = {}) {
  const state = createRunState(workflow, input as never);
  return advance(workflow, state, { type: 'start', id: 'evt_start' }, 0);
}

describe('12.06 approve step', () => {
  it('waits for approval and continues on approve', () => {
    const workflow = ir({
      entry: 'ask',
      steps: {
        ask: {
          kind: 'approve',
          message: expr.lit('Ship invoice?'),
          next: 'done',
        },
        done: { kind: 'succeed', output: expr.lit('shipped') },
      },
    });
    let r = start(workflow);
    expect(r.state.status).toBe('waiting');
    expect(r.state.waiting?.kind).toBe('approval');
    expect(r.effects.some((e) => e.type === 'requestApproval')).toBe(true);

    r = advance(
      workflow,
      r.state,
      {
        type: 'approvalResolved',
        id: 'evt_ok',
        stepId: 'ask',
        decision: 'approved',
        actorUserId: 'user_owner',
      },
      10,
    );
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toBe('shipped');
  });

  it('denies and fails the run by default', () => {
    const workflow = ir({
      entry: 'ask',
      steps: {
        ask: { kind: 'approve', next: 'done' },
        done: { kind: 'succeed' },
      },
    });
    let r = start(workflow);
    r = advance(
      workflow,
      r.state,
      { type: 'approvalResolved', id: 'evt_no', stepId: 'ask', decision: 'denied' },
      5,
    );
    expect(r.state.status).toBe('failed');
    expect(r.state.error?.code).toBe('PERMISSION_DENIED');
  });

  it('onDeny goto routes to an alternate path', () => {
    const workflow = ir({
      entry: 'ask',
      steps: {
        ask: {
          kind: 'approve',
          onDeny: { action: 'goto', stepId: 'denied_path' },
          next: 'done',
        },
        denied_path: { kind: 'succeed', output: expr.lit('denied') },
        done: { kind: 'succeed', output: expr.lit('ok') },
      },
    });
    let r = start(workflow);
    r = advance(
      workflow,
      r.state,
      { type: 'approvalResolved', id: 'evt_no', stepId: 'ask', decision: 'denied' },
      5,
    );
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toBe('denied');
  });
});

describe('12.06 compensation', () => {
  it('runs compensate steps LIFO then fails with the original error', () => {
    const workflow = ir({
      entry: 'charge',
      steps: {
        charge: {
          kind: 'invoke',
          functionId: 'billing.charge',
          versionRange: '^1.0.0',
          input: expr.object({ amount: expr.lit(10) }),
          compensate: 'refund',
          next: 'notify',
        },
        notify: {
          kind: 'invoke',
          functionId: 'crm.notify',
          versionRange: '^1.0.0',
          input: expr.object({}),
          compensate: 'unnotify',
          next: 'done',
        },
        refund: {
          kind: 'setVariable',
          variable: 'refunded',
          value: expr.lit(true),
        },
        unnotify: {
          kind: 'setVariable',
          variable: 'unno',
          value: expr.lit(true),
        },
        done: { kind: 'succeed' },
      },
    });
    let r = start(workflow);
    expect(r.effects[0]?.type).toBe('invokeFunction');
    r = advance(
      workflow,
      r.state,
      { type: 'stepSucceeded', id: 'evt_c1', stepId: 'charge', output: { ok: true } },
      1,
    );
    expect(r.effects[0]?.type).toBe('invokeFunction');
    r = advance(
      workflow,
      r.state,
      {
        type: 'stepFailed',
        id: 'evt_n1',
        stepId: 'notify',
        error: { code: 'INTERNAL', message: 'boom', retryable: false },
      },
      2,
    );
    // Compensation LIFO: unnotify first... but notify never succeeded, so only charge is on stack.
    expect(r.state.vars.refunded).toBe(true);
    expect(r.state.status).toBe('failed');
    expect(r.state.error?.message).toBe('boom');
  });
});

describe('12.06 nested parallel and branch chains', () => {
  it('follows next within a parallel branch before joining', () => {
    const workflow = ir({
      entry: 'p',
      steps: {
        p: {
          kind: 'parallel',
          branches: ['a1', 'b1'],
          join: 'all',
          next: 'done',
        },
        a1: {
          kind: 'setVariable',
          variable: 'a',
          value: expr.lit(1),
          next: 'a2',
        },
        a2: {
          kind: 'setVariable',
          variable: 'a',
          value: expr.lit(2),
        },
        b1: {
          kind: 'setVariable',
          variable: 'b',
          value: expr.lit(9),
        },
        done: {
          kind: 'succeed',
          output: expr.object({ a: expr.ref('vars.a'), b: expr.ref('vars.b') }),
        },
      },
    });
    const r = start(workflow);
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toEqual({ a: 2, b: 9 });
  });

  it('supports nested parallel branches', () => {
    const workflow = ir({
      entry: 'outer',
      steps: {
        outer: {
          kind: 'parallel',
          branches: ['inner', 'leaf'],
          join: 'all',
          next: 'done',
        },
        inner: {
          kind: 'parallel',
          branches: ['x', 'y'],
          join: 'all',
        },
        x: { kind: 'setVariable', variable: 'x', value: expr.lit(1) },
        y: { kind: 'setVariable', variable: 'y', value: expr.lit(2) },
        leaf: { kind: 'setVariable', variable: 'z', value: expr.lit(3) },
        done: {
          kind: 'succeed',
          output: expr.object({
            x: expr.ref('vars.x'),
            y: expr.ref('vars.y'),
            z: expr.ref('vars.z'),
          }),
        },
      },
    });
    const r = start(workflow);
    expect(r.state.status).toBe('succeeded');
    expect(r.state.result).toEqual({ x: 1, y: 2, z: 3 });
  });
});

describe('12.06 type-compat', () => {
  it('rejects static emit payloads that miss required schema fields', () => {
    const workflow = ir({
      entry: 'emit_paid',
      steps: {
        emit_paid: {
          kind: 'emit',
          eventContractId: 'invoice.paid',
          versionRange: '^1.0.0',
          payload: expr.object({ invoiceId: expr.lit('i1') }),
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    expect(validateWorkflowIR(workflow).ok).toBe(true);
    const compat = validateWorkflowTypeCompat(workflow, {
      events: [
        {
          id: 'invoice.paid',
          version: '1.0.0',
          payloadSchema: {
            type: 'object',
            properties: {
              invoiceId: { type: 'string' },
              amount: { type: 'number' },
            },
            required: ['invoiceId', 'amount'],
            additionalProperties: false,
          },
        },
      ],
      functions: [],
    });
    expect(compat.ok).toBe(false);
    expect(compat.diagnostics.some((d) => d.code === 'PAYLOAD_TYPE_MISMATCH')).toBe(true);
  });

  it('accepts compatible static payloads and resolves version ranges', () => {
    const workflow = ir({
      entry: 'emit_paid',
      steps: {
        emit_paid: {
          kind: 'emit',
          eventContractId: 'invoice.paid',
          versionRange: '^1.0.0',
          payload: expr.object({
            invoiceId: expr.lit('i1'),
            amount: expr.lit(12.5),
          }),
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    const compat = validateWorkflowTypeCompat(workflow, {
      events: [
        {
          id: 'invoice.paid',
          version: '1.0.0',
          payloadSchema: {
            type: 'object',
            properties: {
              invoiceId: { type: 'string' },
              amount: { type: 'number' },
            },
            required: ['invoiceId', 'amount'],
          },
        },
      ],
      functions: [],
    });
    expect(compat.ok).toBe(true);
  });
});
