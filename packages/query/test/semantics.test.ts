import { PlatformError } from '@meitheal/contracts';
import { describe, expect, it } from 'vitest';
import {
  DIALECT_FEATURES,
  POSTGRES_SEMANTICS,
  SEMANTIC_DECISIONS,
  SQLITE_SEMANTICS,
  assertFeatureSupported,
  assertQuerySupported,
  f,
  lit,
  q,
} from '../src/index.js';
import { customerSchemaView } from './helpers.js';

const view = customerSchemaView();

describe('SEMANTIC_DECISIONS table', () => {
  it('covers every DialectFeature exactly once', () => {
    expect(SEMANTIC_DECISIONS.map((r) => r.feature).sort()).toEqual([...DIALECT_FEATURES].sort());
  });

  it('SQLITE_SEMANTICS and POSTGRES_SEMANTICS match the decision table', () => {
    for (const row of SEMANTIC_DECISIONS) {
      expect(SQLITE_SEMANTICS.features[row.feature]).toBe(row.sqlite);
      expect(POSTGRES_SEMANTICS.features[row.feature]).toBe(row.postgres);
    }
  });

  it('documents NULL ordering as normalized on both dialects', () => {
    expect(SQLITE_SEMANTICS.features.nullOrdering).toBe('normalized');
    expect(POSTGRES_SEMANTICS.features.nullOrdering).toBe('normalized');
  });

  it('marks unicode CI, json compare/order, float aggregates, avgInteger unsupported', () => {
    for (const dialect of [SQLITE_SEMANTICS, POSTGRES_SEMANTICS]) {
      expect(dialect.features.caseInsensitiveUnicode).toBe('unsupported');
      expect(dialect.features.jsonComparison).toBe('unsupported');
      expect(dialect.features.jsonOrdering).toBe('unsupported');
      expect(dialect.features.floatAggregates).toBe('unsupported');
      expect(dialect.features.avgInteger).toBe('unsupported');
    }
  });
});

describe('assertQuerySupported accept/reject matrix', () => {
  it('accepts ordinary findMany on both dialects', () => {
    const query = q.findMany('tbl_customers', {
      filter: f.and(f.eq('fld_name', lit.text('Ada')), f.startsWith('fld_name', 'A')),
      orderBy: [{ field: 'fld_name', direction: 'asc', nulls: 'first' }],
    });
    expect(() => assertQuerySupported(query, SQLITE_SEMANTICS, { schemaView: view })).not.toThrow();
    expect(() =>
      assertQuerySupported(query, POSTGRES_SEMANTICS, { schemaView: view }),
    ).not.toThrow();
  });

  it('accepts ASCII case-insensitive contains (normalized)', () => {
    const query = q.findMany('tbl_customers', {
      filter: f.contains('fld_name', 'ada', { caseSensitive: false }),
    });
    expect(() => assertQuerySupported(query, SQLITE_SEMANTICS, { schemaView: view })).not.toThrow();
    expect(() =>
      assertQuerySupported(query, POSTGRES_SEMANTICS, { schemaView: view }),
    ).not.toThrow();
  });

  it('rejects json field comparison on both dialects', () => {
    const query = q.findMany('tbl_customers', {
      filter: f.eq('fld_meta', lit.json({ a: 1 })),
    });
    for (const dialect of [SQLITE_SEMANTICS, POSTGRES_SEMANTICS]) {
      expect(() => assertQuerySupported(query, dialect, { schemaView: view })).toThrow(
        PlatformError,
      );
      try {
        assertQuerySupported(query, dialect, { schemaView: view });
      } catch (e) {
        expect(e).toBeInstanceOf(PlatformError);
        expect((e as PlatformError).code).toBe('CAPABILITY_UNAVAILABLE');
      }
    }
  });

  it('rejects json field ordering on both dialects', () => {
    const query = q.findMany('tbl_customers', {
      orderBy: [{ field: 'fld_meta', direction: 'asc', nulls: 'first' }],
    });
    for (const dialect of [SQLITE_SEMANTICS, POSTGRES_SEMANTICS]) {
      expect(() => assertQuerySupported(query, dialect, { schemaView: view })).toThrow(
        PlatformError,
      );
    }
  });

  it('rejects avg of integer on both dialects', () => {
    const query = q.aggregate('tbl_customers', [
      { fn: 'avg', alias: 'mean' as never, field: 'fld_age' as never },
    ]);
    for (const dialect of [SQLITE_SEMANTICS, POSTGRES_SEMANTICS]) {
      expect(() => assertQuerySupported(query, dialect, { schemaView: view })).toThrow(
        PlatformError,
      );
      try {
        assertQuerySupported(query, dialect, { schemaView: view });
      } catch (e) {
        expect((e as PlatformError).code).toBe('CAPABILITY_UNAVAILABLE');
        expect((e as PlatformError).message).toContain('avgInteger');
      }
    }
  });

  it('accepts avg of decimal', () => {
    const query = q.aggregate('tbl_customers', [
      { fn: 'avg', alias: 'mean' as never, field: 'fld_balance' as never },
    ]);
    expect(() => assertQuerySupported(query, SQLITE_SEMANTICS, { schemaView: view })).not.toThrow();
    expect(() =>
      assertQuerySupported(query, POSTGRES_SEMANTICS, { schemaView: view }),
    ).not.toThrow();
  });

  it('accepts sum of bigint (overflow handling available)', () => {
    const query = q.aggregate('tbl_customers', [
      { fn: 'sum', alias: 's' as never, field: 'fld_bigint' as never },
    ]);
    expect(() => assertQuerySupported(query, SQLITE_SEMANTICS, { schemaView: view })).not.toThrow();
    expect(() =>
      assertQuerySupported(query, POSTGRES_SEMANTICS, { schemaView: view }),
    ).not.toThrow();
  });

  it('assertFeatureSupported rejects unsupported capabilities', () => {
    expect(() => assertFeatureSupported(SQLITE_SEMANTICS, 'caseInsensitiveUnicode')).toThrow(
      PlatformError,
    );
    expect(() => assertFeatureSupported(SQLITE_SEMANTICS, 'floatAggregates')).toThrow(
      PlatformError,
    );
    expect(() => assertFeatureSupported(SQLITE_SEMANTICS, 'nullOrdering')).not.toThrow();
  });
});
