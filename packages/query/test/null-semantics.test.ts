import { describe, expect, it } from 'vitest';
import {
  POSTGRES_SEMANTICS,
  SEMANTIC_DECISIONS,
  SQLITE_SEMANTICS,
  defaultNullsForDirection,
  normalizeOrdering,
  fieldIdSchema,
} from '../src/index.js';

describe('NULL semantics table', () => {
  it('platform ASC→NULLS FIRST and DESC→NULLS LAST', () => {
    expect(defaultNullsForDirection('asc')).toBe('first');
    expect(defaultNullsForDirection('desc')).toBe('last');
  });

  it('normalizeOrdering always emits explicit nulls', () => {
    const ordered = normalizeOrdering(
      [
        { field: fieldIdSchema.parse('fld_a'), direction: 'asc' },
        { field: fieldIdSchema.parse('fld_b'), direction: 'desc' },
      ],
      [fieldIdSchema.parse('fld_id')],
    );
    for (const item of ordered) {
      expect(item.nulls === 'first' || item.nulls === 'last').toBe(true);
    }
    expect(ordered[0]?.nulls).toBe('first');
    expect(ordered[1]?.nulls).toBe('last');
    expect(ordered[2]).toEqual({
      field: 'fld_id',
      direction: 'asc',
      nulls: 'first',
    });
  });

  it('both dialects declare nullOrdering as normalized (identical portable SQL)', () => {
    const row = SEMANTIC_DECISIONS.find((r) => r.feature === 'nullOrdering');
    expect(row?.sqlite).toBe('normalized');
    expect(row?.postgres).toBe('normalized');
    expect(SQLITE_SEMANTICS.features.nullOrdering).toBe('normalized');
    expect(POSTGRES_SEMANTICS.features.nullOrdering).toBe('normalized');
  });

  it('both dialects use identical 3-valued NULL comparison logic', () => {
    expect(SQLITE_SEMANTICS.features.nullComparison3VL).toBe('identical');
    expect(POSTGRES_SEMANTICS.features.nullComparison3VL).toBe('identical');
  });

  it('empty-set aggregate NULL behaviour is identical on both dialects', () => {
    expect(SQLITE_SEMANTICS.features.aggregateEmptySet).toBe('identical');
    expect(POSTGRES_SEMANTICS.features.aggregateEmptySet).toBe('identical');
    expect(SQLITE_SEMANTICS.features.aggregateNullSkip).toBe('identical');
    expect(POSTGRES_SEMANTICS.features.aggregateNullSkip).toBe('identical');
  });
});
