import { describe, expect, it } from 'vitest';
import { collectFieldRefs, combineFilters, f, lit, q } from '../src/index.js';

describe('collectFieldRefs', () => {
  it('collects select fields', () => {
    const refs = collectFieldRefs(q.findMany('tbl_customers', { select: ['fld_name', 'fld_age'] }));
    expect(refs.sort()).toEqual(['fld_age', 'fld_name']);
  });

  it('collects fields only used in filters', () => {
    const refs = collectFieldRefs(
      q.findMany('tbl_customers', {
        filter: f.and(f.eq('fld_active', lit.boolean(true)), f.isNull('fld_notes')),
      }),
    );
    expect(refs.sort()).toEqual(['fld_active', 'fld_notes']);
  });

  it('collects fields only used in sorts', () => {
    const refs = collectFieldRefs(
      q.findMany('tbl_customers', {
        orderBy: [
          { field: 'fld_created', direction: 'desc' },
          { field: 'fld_name', direction: 'asc' },
        ],
      }),
    );
    expect(refs.sort()).toEqual(['fld_created', 'fld_name']);
  });

  it('collects fields only used in aggregates', () => {
    const refs = collectFieldRefs(
      q.aggregate('tbl_customers', [
        { fn: 'count', alias: 'n' as never },
        { fn: 'sum', alias: 's' as never, field: 'fld_balance' as never },
        { fn: 'max', alias: 'm' as never, field: 'fld_age' as never },
      ]),
    );
    expect(refs.sort()).toEqual(['fld_age', 'fld_balance']);
  });

  it('collects nested include select/filter/order fields', () => {
    const refs = collectFieldRefs(
      q.findMany('tbl_customers', {
        select: ['fld_id'],
        include: [
          {
            reference: 'ref_orders' as never,
            select: ['fld_total' as never],
            filter: f.gt('fld_qty' as never, lit.integer(0)),
            orderBy: [{ field: 'fld_when' as never, direction: 'asc' }],
          },
        ],
      }),
    );
    expect(refs.sort()).toEqual(['fld_id', 'fld_qty', 'fld_total', 'fld_when']);
  });

  it('collects create/update data fields', () => {
    expect(
      collectFieldRefs(
        q.create('tbl_customers', { fld_name: lit.text('A'), fld_active: lit.boolean(true) }),
      ).sort(),
    ).toEqual(['fld_active', 'fld_name']);
    expect(
      collectFieldRefs(
        q.update('tbl_customers', lit.uuid('11111111-1111-4111-8111-111111111111'), {
          fld_notes: lit.text('x'),
        }),
      ),
    ).toEqual(['fld_notes']);
  });

  it('deduplicates repeated field refs', () => {
    const refs = collectFieldRefs(
      q.findMany('tbl_customers', {
        select: ['fld_name'],
        filter: f.eq('fld_name', lit.text('Ada')),
        orderBy: [{ field: 'fld_name', direction: 'asc' }],
      }),
    );
    expect(refs).toEqual(['fld_name']);
  });
});

describe('combineFilters', () => {
  it('returns undefined when both undefined', () => {
    expect(combineFilters(undefined, undefined)).toBeUndefined();
  });

  it('returns the defined side when the other is undefined', () => {
    const a = f.eq('fld_name', lit.text('A'));
    expect(combineFilters(a, undefined)).toBe(a);
    expect(combineFilters(undefined, a)).toBe(a);
  });

  it('AND-composes two predicates', () => {
    const a = f.eq('fld_name', lit.text('A'));
    const b = f.eq('fld_active', lit.boolean(true));
    expect(combineFilters(a, b)).toEqual({ op: 'and', args: [a, b] });
  });

  it('flattens adjacent and nodes', () => {
    const a = f.and(f.eq('fld_name', lit.text('A')), f.isNotNull('fld_notes'));
    const b = f.eq('fld_active', lit.boolean(true));
    const combined = combineFilters(a, b);
    expect(combined?.op).toBe('and');
    if (combined?.op === 'and' && a.op === 'and') {
      expect(combined.args).toEqual([a.args[0], a.args[1], b]);
    }
  });

  it('flattens when both are and', () => {
    const a = f.and(f.eq('fld_name', lit.text('A')));
    const b = f.and(f.eq('fld_active', lit.boolean(true)));
    const combined = combineFilters(a, b);
    expect(combined?.op).toBe('and');
    if (combined?.op === 'and' && a.op === 'and' && b.op === 'and') {
      expect(combined.args).toEqual([a.args[0], b.args[0]]);
    }
  });
});
