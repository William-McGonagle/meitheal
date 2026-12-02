import { describe, expect, it } from 'vitest';
import { advance, createRunState, expr, migrateRunState, TestClock } from '../src/index.js';
import { ir } from './helpers.js';

describe('migrateRunState', () => {
  it('compatible when stable step ids and kinds match', () => {
    const oldIr = ir({
      version: '1.0.0',
      entry: 'a',
      steps: {
        a: { kind: 'setVariable', variable: 'x', value: expr.lit(1), next: 'done' },
        done: { kind: 'succeed' },
      },
    });
    const newIr = ir({
      version: '1.1.0',
      entry: 'a',
      steps: {
        a: {
          name: 'Renamed display',
          kind: 'setVariable',
          variable: 'x',
          value: expr.lit(1),
          next: 'done',
        },
        done: { kind: 'succeed' },
        extra: { kind: 'succeed' },
      },
    });
    let state = createRunState(oldIr);
    state = advance(oldIr, state, { type: 'start', id: 's' }, 0).state;
    const result = migrateRunState(oldIr, newIr, state);
    expect(result.compatible).toBe(true);
    expect(result.state?.workflowVersion).toBe('1.1.0');
  });

  it('incompatible when completed step id removed', () => {
    const oldIr = ir({
      version: '1.0.0',
      entry: 'a',
      steps: {
        a: { kind: 'wait', durationMs: 1000, next: 'done' },
        done: { kind: 'succeed' },
      },
    });
    const newIr = ir({
      version: '2.0.0',
      entry: 'done',
      steps: {
        done: { kind: 'succeed' },
      },
    });
    let state = createRunState(oldIr);
    state = advance(oldIr, state, { type: 'start', id: 's' }, 0).state;
    expect(state.status).toBe('waiting');
    const result = migrateRunState(oldIr, newIr, state);
    expect(result.compatible).toBe(false);
    expect(result.reasons.some((r) => r.includes('a'))).toBe(true);
  });

  it('incompatible when kind changes for in-flight step', () => {
    const oldIr = ir({
      version: '1.0.0',
      entry: 'a',
      steps: {
        a: { kind: 'wait', durationMs: 1000, next: 'done' },
        done: { kind: 'succeed' },
      },
    });
    const newIr = ir({
      version: '2.0.0',
      entry: 'a',
      steps: {
        a: {
          kind: 'invoke',
          functionId: 'crm.fn',
          versionRange: '^1.0.0',
          input: expr.object({}),
          next: 'done',
        },
        done: { kind: 'succeed' },
      },
    });
    let state = createRunState(oldIr);
    state = advance(oldIr, state, { type: 'start', id: 's' }, 0).state;
    const result = migrateRunState(oldIr, newIr, state);
    expect(result.compatible).toBe(false);
    expect(result.reasons.some((r) => /kind changed/.test(r))).toBe(true);
  });
});

describe('TestClock', () => {
  it('starts at given time and advances', () => {
    const clock = new TestClock(10);
    expect(clock.now()).toBe(10);
    expect(clock.advance(5)).toBe(15);
    expect(clock.set(100)).toBe(100);
  });

  it('rejects negative advance and rewind', () => {
    const clock = new TestClock(0);
    expect(() => clock.advance(-1)).toThrow();
    clock.advance(10);
    expect(() => clock.set(5)).toThrow();
  });
});
