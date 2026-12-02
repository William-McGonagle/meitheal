import { describe, expect, it } from 'vitest';
import { f, lit, q, validateQuery } from '../src/index.js';
import { customerSchemaView } from './helpers.js';

const view = customerSchemaView();

describe('type-mismatch rejection', () => {
  it('rejects text literal against integer field', () => {
    const r = validateQuery(
      q.findMany('tbl_customers', { filter: f.eq('fld_age', lit.text('nope')) }),
      { schemaView: view },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.diagnostics.some((d) => d.message.includes('type mismatch'))).toBe(true);
  });

  it('rejects integer against uuid primary key', () => {
    const r = validateQuery(q.findById('tbl_customers', lit.integer(1)), { schemaView: view });
    expect(r.ok).toBe(false);
  });

  it('rejects boolean against text field', () => {
    const r = validateQuery(
      q.findMany('tbl_customers', { filter: f.eq('fld_name', lit.boolean(true)) }),
      { schemaView: view },
    );
    expect(r.ok).toBe(false);
  });

  it('rejects null literal against non-nullable field in eq', () => {
    const r = validateQuery(q.findMany('tbl_customers', { filter: f.eq('fld_name', lit.null()) }), {
      schemaView: view,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.diagnostics.some((d) => d.message.includes('isNull'))).toBe(true);
    }
  });

  it('allows null literal against nullable field only via isNull (eq still rejected)', () => {
    const eqNull = validateQuery(
      q.findMany('tbl_customers', { filter: f.eq('fld_notes', lit.null()) }),
      { schemaView: view },
    );
    expect(eqNull.ok).toBe(false);
    const isNull = validateQuery(q.findMany('tbl_customers', { filter: f.isNull('fld_notes') }), {
      schemaView: view,
    });
    expect(isNull.ok).toBe(true);
  });

  it('rejects ordered comparison on boolean', () => {
    const r = validateQuery(
      q.findMany('tbl_customers', { filter: f.lt('fld_active', lit.boolean(true)) }),
      { schemaView: view },
    );
    expect(r.ok).toBe(false);
  });

  it('rejects ordered comparison with null literal', () => {
    const r = validateQuery(q.findMany('tbl_customers', { filter: f.lt('fld_age', lit.null()) }), {
      schemaView: view,
    });
    expect(r.ok).toBe(false);
  });

  it('rejects startsWith on non-text field', () => {
    const r = validateQuery(q.findMany('tbl_customers', { filter: f.startsWith('fld_age', '1') }), {
      schemaView: view,
    });
    expect(r.ok).toBe(false);
  });

  it('rejects in-list with mixed types', () => {
    const r = validateQuery(
      q.findMany('tbl_customers', {
        filter: f.in('fld_name', [lit.text('a'), lit.integer(1)]),
      }),
      { schemaView: view },
    );
    expect(r.ok).toBe(false);
  });

  it('rejects avg on integer field', () => {
    const r = validateQuery(
      q.aggregate('tbl_customers', [
        { fn: 'avg', alias: 'mean' as never, field: 'fld_age' as never },
      ]),
      { schemaView: view },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.diagnostics.some((d) => d.message.includes('decimal'))).toBe(true);
  });

  it('rejects sum on text field', () => {
    const r = validateQuery(
      q.aggregate('tbl_customers', [
        { fn: 'sum', alias: 's' as never, field: 'fld_name' as never },
      ]),
      { schemaView: view },
    );
    expect(r.ok).toBe(false);
  });

  it('rejects unknown table', () => {
    const r = validateQuery(q.findMany('tbl_missing'), { schemaView: view });
    expect(r.ok).toBe(false);
  });

  it('rejects unknown field', () => {
    const r = validateQuery(
      q.findMany('tbl_customers', { filter: f.eq('fld_nope', lit.text('x')) }),
      { schemaView: view },
    );
    expect(r.ok).toBe(false);
  });

  it('rejects filter on non-filterable field', () => {
    const r = validateQuery(
      q.findMany('tbl_customers', { filter: f.eq('fld_meta', lit.json({ a: 1 })) }),
      { schemaView: view },
    );
    expect(r.ok).toBe(false);
  });

  it('rejects order on non-sortable field', () => {
    const r = validateQuery(
      q.findMany('tbl_customers', {
        orderBy: [{ field: 'fld_meta', direction: 'asc' }],
      }),
      { schemaView: view },
    );
    expect(r.ok).toBe(false);
  });

  it('reports ALL diagnostics (multiple errors)', () => {
    const r = validateQuery(
      q.findMany('tbl_customers', {
        filter: f.and(f.eq('fld_missing', lit.text('x')), f.eq('fld_age', lit.text('bad'))),
        orderBy: [{ field: 'fld_meta', direction: 'asc' }],
        select: ['fld_ghost'],
      }),
      { schemaView: view },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.diagnostics.length).toBeGreaterThanOrEqual(3);
  });

  it('accepts matching types', () => {
    const r = validateQuery(
      q.findMany('tbl_customers', {
        filter: f.and(
          f.eq('fld_name', lit.text('Ada')),
          f.gte('fld_balance', lit.decimal('0')),
          f.eq('fld_active', lit.boolean(true)),
        ),
      }),
      { schemaView: view },
    );
    expect(r.ok).toBe(true);
  });
});
