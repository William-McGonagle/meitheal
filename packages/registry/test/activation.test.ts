import { describe, expect, it } from 'vitest';
import {
  ACTIVATION_TRANSITIONS,
  assertTransition,
  canTransition,
  isTerminalActivation,
  recoveryAction,
  transitionActivation,
  type ActivationJournalEntry,
  type ActivationState,
} from '../src/index.js';
import { DIGEST_A } from './helpers.js';

function entry(state: ActivationState): ActivationJournalEntry {
  return {
    id: 'act_1',
    releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    fromReleaseId: null,
    environment: 'env_local',
    state,
    planDigest: DIGEST_A,
    detail: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('activation state machine', () => {
  it('allows the happy path planned → migrating → verified → activated', () => {
    let e = entry('planned');
    e = transitionActivation(e, 'migrating', '2026-01-01T00:00:01.000Z');
    expect(e.state).toBe('migrating');
    e = transitionActivation(e, 'verified', '2026-01-01T00:00:02.000Z');
    expect(e.state).toBe('verified');
    e = transitionActivation(e, 'activated', '2026-01-01T00:00:03.000Z');
    expect(e.state).toBe('activated');
    expect(isTerminalActivation(e.state)).toBe(true);
  });

  it('allows failure from planned/migrating/verified', () => {
    for (const from of ['planned', 'migrating', 'verified'] as const) {
      expect(canTransition(from, 'failed')).toBe(true);
    }
  });

  it('allows rolled_back from activated and failed', () => {
    expect(canTransition('activated', 'rolled_back')).toBe(true);
    expect(canTransition('failed', 'rolled_back')).toBe(true);
  });

  it('rejects illegal transitions', () => {
    const illegal: Array<[ActivationState, ActivationState]> = [
      ['planned', 'activated'],
      ['planned', 'verified'],
      ['migrating', 'activated'],
      ['activated', 'migrating'],
      ['rolled_back', 'planned'],
      ['failed', 'activated'],
      ['verified', 'migrating'],
    ];
    for (const [from, to] of illegal) {
      expect(canTransition(from, to), `${from}→${to}`).toBe(false);
      expect(() => assertTransition(from, to)).toThrow(/illegal activation/);
    }
  });

  it('recoveryAction rolls forward only when verified', () => {
    expect(recoveryAction('verified')).toBe('roll_forward');
    expect(recoveryAction('planned')).toBe('roll_back');
    expect(recoveryAction('migrating')).toBe('roll_back');
    expect(recoveryAction('failed')).toBe('roll_back');
    expect(recoveryAction('activated')).toBe('noop');
    expect(recoveryAction('rolled_back')).toBe('noop');
  });

  it('exposes a complete transition table', () => {
    const states = Object.keys(ACTIVATION_TRANSITIONS) as ActivationState[];
    expect(states.sort()).toEqual(
      ['activated', 'failed', 'migrating', 'planned', 'rolled_back', 'verified'].sort(),
    );
  });

  it('preserves detail unless overridden', () => {
    const e = transitionActivation(
      { ...entry('planned'), detail: { step: 'init' } },
      'migrating',
      '2026-01-01T00:00:01.000Z',
    );
    expect(e.detail).toEqual({ step: 'init' });
    const e2 = transitionActivation(e, 'failed', '2026-01-01T00:00:02.000Z', {
      reason: 'boom',
    });
    expect(e2.detail).toEqual({ reason: 'boom' });
  });
});
