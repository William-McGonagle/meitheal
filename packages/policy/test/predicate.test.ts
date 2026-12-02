import { describe, expect, it } from 'vitest';
import {
  MAX_PREDICATE_DEPTH,
  MAX_PREDICATE_NODES,
  evaluateRowPredicate,
  rowPredicateSchema,
  type RowPredicate,
} from '../src/index.js';

describe('rowPredicateSchema limits', () => {
  it('accepts a simple predicate', () => {
    const p = rowPredicateSchema.parse({
      op: 'eq',
      field: 'ownerId',
      value: { ref: 'actor.userId' },
    });
    expect(p.op).toBe('eq');
  });

  it('rejects depth beyond MAX_PREDICATE_DEPTH', () => {
    let pred: RowPredicate = { op: 'isNull', field: 'a' };
    for (let i = 0; i < MAX_PREDICATE_DEPTH; i++) {
      pred = { op: 'not', arg: pred };
    }
    // depth = MAX_PREDICATE_DEPTH + 1
    expect(rowPredicateSchema.safeParse(pred).success).toBe(false);
  });

  it('rejects node count beyond MAX_PREDICATE_NODES', () => {
    const args: RowPredicate[] = [];
    for (let i = 0; i < MAX_PREDICATE_NODES; i++) {
      args.push({ op: 'isNull', field: `f${i}` });
    }
    // 1 (and) + MAX_PREDICATE_NODES children > MAX
    expect(rowPredicateSchema.safeParse({ op: 'and', args }).success).toBe(false);
  });

  it('rejects unknown ops and code-like strings', () => {
    expect(rowPredicateSchema.safeParse({ op: 'eval', code: 'row.x === 1' }).success).toBe(false);
    expect(rowPredicateSchema.safeParse({ op: 'eq', field: 'a; drop', value: 1 }).success).toBe(
      false,
    );
  });
});

describe('evaluateRowPredicate', () => {
  const ctx = { userId: 'usr_1' };

  it('eq / ne / in / isNull / and / or / not', () => {
    expect(
      evaluateRowPredicate(
        { op: 'eq', field: 'ownerId', value: { ref: 'actor.userId' } },
        {
          ownerId: 'usr_1',
        },
        ctx,
      ),
    ).toBe(true);

    expect(
      evaluateRowPredicate({ op: 'ne', field: 'status', value: 'closed' }, { status: 'open' }),
    ).toBe(true);

    expect(
      evaluateRowPredicate(
        { op: 'in', field: 'status', values: ['open', 'pending'] },
        { status: 'pending' },
      ),
    ).toBe(true);

    expect(evaluateRowPredicate({ op: 'isNull', field: 'deletedAt' }, {})).toBe(true);
    expect(evaluateRowPredicate({ op: 'isNull', field: 'deletedAt' }, { deletedAt: null })).toBe(
      true,
    );
    expect(evaluateRowPredicate({ op: 'isNull', field: 'deletedAt' }, { deletedAt: 'x' })).toBe(
      false,
    );

    expect(
      evaluateRowPredicate(
        {
          op: 'and',
          args: [
            { op: 'eq', field: 'a', value: 1 },
            { op: 'eq', field: 'b', value: 2 },
          ],
        },
        { a: 1, b: 2 },
      ),
    ).toBe(true);

    expect(
      evaluateRowPredicate(
        {
          op: 'or',
          args: [
            { op: 'eq', field: 'a', value: 9 },
            { op: 'eq', field: 'b', value: 2 },
          ],
        },
        { a: 1, b: 2 },
      ),
    ).toBe(true);

    expect(
      evaluateRowPredicate({ op: 'not', arg: { op: 'eq', field: 'a', value: 1 } }, { a: 2 }),
    ).toBe(true);
  });

  it('fails closed when context ref is missing', () => {
    expect(
      evaluateRowPredicate(
        { op: 'eq', field: 'ownerId', value: { ref: 'actor.userId' } },
        { ownerId: 'usr_1' },
        {},
      ),
    ).toBe(false);
  });
});
