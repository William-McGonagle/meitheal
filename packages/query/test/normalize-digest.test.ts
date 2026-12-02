import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PAGE_SIZE,
  defaultNullsForDirection,
  f,
  lit,
  normalizeOrdering,
  normalizeQuery,
  q,
  queryDigest,
  fieldIdSchema,
} from '../src/index.js';
import { customerSchemaView } from './helpers.js';

const view = customerSchemaView();

describe('normalizeQuery and ordering', () => {
  it('fills default page size', () => {
    const n = normalizeQuery(q.findMany('tbl_customers'), { schemaView: view });
    if (n.op !== 'findMany') throw new Error('expected findMany');
    expect(n.limit).toBe(DEFAULT_PAGE_SIZE);
  });

  it('fills nulls defaults: ASC→first, DESC→last', () => {
    expect(defaultNullsForDirection('asc')).toBe('first');
    expect(defaultNullsForDirection('desc')).toBe('last');
    const n = normalizeQuery(
      q.findMany('tbl_customers', {
        orderBy: [
          { field: 'fld_name', direction: 'asc' },
          { field: 'fld_created', direction: 'desc' },
        ],
      }),
      { schemaView: view },
    );
    if (n.op !== 'findMany') throw new Error('expected findMany');
    expect(n.orderBy[0]?.nulls).toBe('first');
    expect(n.orderBy[1]?.nulls).toBe('last');
  });

  it('appends primary key as deterministic tiebreak', () => {
    const n = normalizeQuery(
      q.findMany('tbl_customers', {
        orderBy: [{ field: 'fld_name', direction: 'asc', nulls: 'first' }],
      }),
      { schemaView: view },
    );
    if (n.op !== 'findMany') throw new Error('expected findMany');
    expect(n.orderBy.map((o) => o.field)).toEqual(['fld_name', 'fld_id']);
    expect(n.orderBy[1]).toEqual({ field: 'fld_id', direction: 'asc', nulls: 'first' });
  });

  it('does not duplicate PK if already present', () => {
    const ordered = normalizeOrdering(
      [{ field: fieldIdSchema.parse('fld_id'), direction: 'desc', nulls: 'last' }],
      [fieldIdSchema.parse('fld_id')],
    );
    expect(ordered).toHaveLength(1);
  });

  it('makes caseSensitive explicit on text filters', () => {
    const n = normalizeQuery(
      q.findMany('tbl_customers', {
        filter: f.contains('fld_name', 'ada'),
      }),
      { schemaView: view },
    );
    if (n.op !== 'findMany' || n.filter?.op !== 'contains') throw new Error('bad');
    expect(n.filter.caseSensitive).toBe(true);
  });

  it('digest is deterministic for equal normalized queries', async () => {
    const a = normalizeQuery(
      q.findMany('tbl_customers', {
        filter: f.eq('fld_name', lit.text('Ada')),
        orderBy: [{ field: 'fld_name', direction: 'asc' }],
      }),
      { schemaView: view },
    );
    const b = normalizeQuery(
      q.findMany('tbl_customers', {
        filter: f.eq('fld_name', lit.text('Ada')),
        orderBy: [{ field: 'fld_name', direction: 'asc' }],
      }),
      { schemaView: view },
    );
    expect(await queryDigest(a)).toBe(await queryDigest(b));
  });

  it('digest differs when filter differs', async () => {
    const a = normalizeQuery(
      q.findMany('tbl_customers', { filter: f.eq('fld_name', lit.text('Ada')) }),
      { schemaView: view },
    );
    const b = normalizeQuery(
      q.findMany('tbl_customers', { filter: f.eq('fld_name', lit.text('Grace')) }),
      { schemaView: view },
    );
    expect(await queryDigest(a)).not.toBe(await queryDigest(b));
  });
});
