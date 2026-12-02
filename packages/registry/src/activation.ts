import { PlatformError, type JsonValue } from '@meitheal/contracts';
import type { ActivationJournalEntry, ActivationState } from './types.js';

/** Legal transitions for the activation state machine. */
export const ACTIVATION_TRANSITIONS: Readonly<Record<ActivationState, readonly ActivationState[]>> =
  {
    planned: ['migrating', 'failed'],
    migrating: ['verified', 'failed'],
    verified: ['activated', 'failed'],
    activated: ['rolled_back'],
    failed: ['rolled_back'],
    rolled_back: [],
  };

export function canTransition(from: ActivationState, to: ActivationState): boolean {
  const allowed = ACTIVATION_TRANSITIONS[from];
  return allowed.includes(to);
}

export function assertTransition(from: ActivationState, to: ActivationState): void {
  if (!canTransition(from, to)) {
    throw new PlatformError('CONFLICT', `illegal activation transition ${from} → ${to}`, {
      details: { from, to, allowed: [...ACTIVATION_TRANSITIONS[from]] },
    });
  }
}

export function transitionActivation(
  entry: ActivationJournalEntry,
  to: ActivationState,
  updatedAt: string,
  detail?: { readonly [key: string]: JsonValue } | null,
): ActivationJournalEntry {
  assertTransition(entry.state, to);
  return {
    ...entry,
    state: to,
    updatedAt,
    detail: detail === undefined ? entry.detail : detail,
  };
}

/** Whether an interrupted journal should roll forward (verified) or back. */
export function recoveryAction(state: ActivationState): 'roll_forward' | 'roll_back' | 'noop' {
  switch (state) {
    case 'verified':
      return 'roll_forward';
    case 'planned':
    case 'migrating':
    case 'failed':
      return 'roll_back';
    case 'activated':
    case 'rolled_back':
      return 'noop';
  }
}

export function isTerminalActivation(state: ActivationState): boolean {
  return state === 'activated' || state === 'rolled_back';
}
