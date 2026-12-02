import { describe, expect, it } from 'vitest';
import {
  canonicalizeWorkflow,
  defineWorkflow,
  expr,
  freezeDeep,
  isDeepFrozen,
  validateWorkflowIR,
  workflowDigest,
  WorkflowAuthoringError,
} from '../src/index.js';
import { def, ir } from './helpers.js';

describe('defineWorkflow + canonicalize + digest', () => {
  it('builds the customer follow-up example (invoke → wait → branch → emit)', async () => {
    const followUp = defineWorkflow({
      id: 'crm.invoice-followup',
      version: '1.0.0',
      triggers: [
        {
          kind: 'event',
          eventContractId: 'invoicing.invoice-paid',
          versionRange: '^1.0.0',
        },
      ],
      entry: 'notify_owner',
      steps: {
        notify_owner: {
          name: 'Notify account owner',
          kind: 'invoke',
          functionId: 'crm.notify-owner',
          versionRange: '^1.0.0',
          input: expr.object({ customerId: expr.ref('input.customerId') }),
          next: 'wait_two_days',
        },
        wait_two_days: {
          name: 'Wait two days',
          kind: 'wait',
          durationMs: 2 * 24 * 60 * 60 * 1000,
          next: 'check_engagement',
        },
        check_engagement: {
          kind: 'branch',
          cases: [
            {
              condition: expr.eq(expr.ref('input.engaged'), expr.lit(true)),
              goto: 'done',
            },
          ],
          else: 'send_reminder',
        },
        send_reminder: {
          kind: 'emit',
          eventContractId: 'crm.followup-reminder',
          versionRange: '^1.0.0',
          payload: expr.object({ customerId: expr.ref('input.customerId') }),
          next: 'done',
        },
        done: { kind: 'succeed', output: expr.object({ status: expr.lit('ok') }) },
      },
    });

    const canonical = canonicalizeWorkflow(followUp);
    expect(validateWorkflowIR(canonical).ok).toBe(true);
    expect(isDeepFrozen(canonical)).toBe(true);
    expect(canonical.steps.map((s) => s.id)).toEqual([
      'check_engagement',
      'done',
      'notify_owner',
      'send_reminder',
      'wait_two_days',
    ]);
    const digest = await workflowDigest(canonical);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('DSL → IR is deterministic (key order independent)', async () => {
    const a = ir({
      entry: 'a',
      steps: {
        b: { kind: 'succeed' },
        a: { kind: 'setVariable', variable: 'x', value: expr.lit(1), next: 'b' },
      },
    });
    const b = ir({
      entry: 'a',
      steps: {
        a: { kind: 'setVariable', variable: 'x', value: expr.lit(1), next: 'b' },
        b: { kind: 'succeed' },
      },
    });
    expect(await workflowDigest(a)).toBe(await workflowDigest(b));
  });

  it('digest changes when semantics change', async () => {
    const a = ir({
      entry: 'done',
      steps: { done: { kind: 'succeed', output: expr.lit('a') } },
    });
    const b = ir({
      entry: 'done',
      steps: { done: { kind: 'succeed', output: expr.lit('b') } },
    });
    expect(await workflowDigest(a)).not.toBe(await workflowDigest(b));
  });

  it('rejects invalid workflow id', () => {
    expect(() =>
      defineWorkflow({
        id: 'Not-Valid',
        version: '1.0.0',
        triggers: [{ kind: 'manual' }],
        entry: 'done',
        steps: { done: { kind: 'succeed' } },
      }),
    ).toThrow(WorkflowAuthoringError);
  });

  it('rejects invalid version', () => {
    expect(() =>
      defineWorkflow({
        id: 'crm.x',
        version: 'v1',
        triggers: [{ kind: 'manual' }],
        entry: 'done',
        steps: { done: { kind: 'succeed' } },
      }),
    ).toThrow(/semver/);
  });

  it('rejects empty triggers', () => {
    expect(() =>
      defineWorkflow({
        id: 'crm.x',
        version: '1.0.0',
        triggers: [],
        entry: 'done',
        steps: { done: { kind: 'succeed' } },
      }),
    ).toThrow(/trigger/);
  });

  it('rejects missing entry step', () => {
    expect(() =>
      defineWorkflow({
        id: 'crm.x',
        version: '1.0.0',
        triggers: [{ kind: 'manual' }],
        entry: 'missing',
        steps: { done: { kind: 'succeed' } },
      }),
    ).toThrow(/not declared/);
  });

  it('rejects invalid step id grammar', () => {
    expect(() =>
      defineWorkflow({
        id: 'crm.x',
        version: '1.0.0',
        triggers: [{ kind: 'manual' }],
        entry: 'Bad-Id',
        steps: { 'Bad-Id': { kind: 'succeed' } },
      }),
    ).toThrow(/step id/);
  });

  it('rejects unsupported step kind at canonicalize', () => {
    expect(() =>
      canonicalizeWorkflow(
        def({
          entry: 'x',
          steps: { x: { kind: 'invoke' as 'succeed' } },
        }),
      ),
    ).toThrow();
  });

  it('stable step id is distinct from display name', () => {
    const canonical = ir({
      entry: 'notify_owner',
      steps: {
        notify_owner: {
          name: 'Send notification',
          kind: 'succeed',
        },
      },
    });
    expect(canonical.steps[0]!.id).toBe('notify_owner');
    expect(canonical.steps[0]!.name).toBe('Send notification');
  });

  it('deep freeze prevents mutation', () => {
    const canonical = freezeDeep(ir({ entry: 'done', steps: { done: { kind: 'succeed' } } }));
    expect(() => {
      (canonical as { entry: string }).entry = 'other';
    }).toThrow();
  });
});
