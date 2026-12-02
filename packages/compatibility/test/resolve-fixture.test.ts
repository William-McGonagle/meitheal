import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import { f, lit, q, type Query, type WireLiteral } from '@meitheal/query';
import { resolveQuery, translateRowOut, translatePatchIn } from '../src/index.js';
import { fixtureAdapter, schemaV1, schemaV2 } from './fixture.js';

const adapter = fixtureAdapter();
const opts = { consumerSchema: schemaV1(), physicalSchema: schemaV2() };

function wl(v: WireLiteral): WireLiteral {
  return v;
}

describe('resolveQuery + translate (05.08 fixture)', () => {
  it('rewrites active=true filter to status eq active', () => {
    const consumer: Query = q.findMany('tbl_customer', {
      filter: f.eq('fld_active', lit.boolean(true)),
    });
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical).toMatchObject({
      op: 'findMany',
      table: 'tbl_customer',
      filter: { op: 'eq', field: 'fld_status', value: { type: 'text', value: 'active' } },
    });
  });

  it('rewrites active=false to status in (inactive, suspended)', () => {
    const consumer: Query = q.findMany('tbl_customer', {
      filter: f.eq('fld_active', lit.boolean(false)),
    });
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical.op).toBe('findMany');
    if (physical.op !== 'findMany') return;
    expect(physical.filter?.op).toBe('in');
    if (physical.filter?.op !== 'in') return;
    expect(physical.filter.field).toBe('fld_status');
    const values = physical.filter.values.map((v) => (v.type === 'text' ? v.value : v));
    expect(values.sort()).toEqual(['inactive', 'suspended'].sort());
  });

  it('rejects sort on mapped active (not order-preserving)', () => {
    const consumer: Query = q.findMany('tbl_customer', {
      orderBy: [{ field: 'fld_active', direction: 'asc' }],
    });
    expect(() => resolveQuery(adapter, consumer, opts)).toThrow(PlatformError);
    try {
      resolveQuery(adapter, consumer, opts);
    } catch (e) {
      expect(e).toBeInstanceOf(PlatformError);
      expect((e as PlatformError).code).toBe('CAPABILITY_UNAVAILABLE');
    }
  });

  it('allows sort on renamed name field', () => {
    const consumer: Query = q.findMany('tbl_customer', {
      orderBy: [{ field: 'fld_name', direction: 'asc' }],
    });
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical).toMatchObject({
      op: 'findMany',
      orderBy: [{ field: 'fld_name', direction: 'asc' }],
    });
  });

  it('create translates active→status and omits industry (NULL/default)', () => {
    const consumer: Query = q.create('tbl_customer', {
      fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
      fld_name: lit.text('Acme'),
      fld_active: lit.boolean(true),
    });
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical.op).toBe('create');
    if (physical.op !== 'create') return;
    expect(Object.keys(physical.data).sort()).toEqual(['fld_id', 'fld_name', 'fld_status'].sort());
    expect(physical.data['fld_status']).toEqual({ type: 'text', value: 'active' });
    expect(physical.data['fld_industry']).toBeUndefined();
  });

  it('create with active=false writes inactive', () => {
    const consumer: Query = q.create('tbl_customer', {
      fld_id: lit.uuid('00000000-0000-4000-8000-000000000002'),
      fld_name: lit.text('Beta'),
      fld_active: lit.boolean(false),
    });
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical.op).toBe('create');
    if (physical.op !== 'create') return;
    expect(physical.data['fld_status']).toEqual({ type: 'text', value: 'inactive' });
  });

  it('update without active leaves status untouched', () => {
    const consumer: Query = q.update(
      'tbl_customer',
      lit.uuid('00000000-0000-4000-8000-000000000001'),
      { fld_name: lit.text('Acme Corp') },
    );
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical.op).toBe('update');
    if (physical.op !== 'update') return;
    expect(Object.keys(physical.data)).toEqual(['fld_name']);
    expect(physical.data['fld_status']).toBeUndefined();
    expect(physical.data['fld_industry']).toBeUndefined();
  });

  it('update preserves expectedRevision unchanged', () => {
    const consumer: Query = {
      op: 'update',
      table: 'tbl_customer' as never,
      id: lit.uuid('00000000-0000-4000-8000-000000000001'),
      data: { fld_name: lit.text('X') },
      expectedRevision: '42',
    };
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical.op).toBe('update');
    if (physical.op !== 'update') return;
    expect(physical.expectedRevision).toBe('42');
  });

  it('old-client full-record RMW preserves industry by construction', () => {
    // Consumer only knows id, name, active — translated patch never includes industry
    const patch = translatePatchIn(adapter, 'tbl_customer', {
      fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
      fld_name: lit.text('Acme'),
      fld_active: lit.boolean(true),
    });
    expect(Object.keys(patch).sort()).toEqual(['fld_id', 'fld_name', 'fld_status'].sort());
    expect(patch['fld_industry']).toBeUndefined();
  });

  it('translateRowOut maps status active→true and drops industry', () => {
    const row = translateRowOut(adapter, 'tbl_customer', {
      fld_id: wl(lit.uuid('00000000-0000-4000-8000-000000000001')),
      fld_name: wl(lit.text('Acme')),
      fld_status: wl(lit.text('active')),
      fld_industry: wl(lit.text('tech')),
    });
    expect(row).toEqual({
      fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
      fld_name: lit.text('Acme'),
      fld_active: lit.boolean(true),
    });
    expect(row['fld_industry']).toBeUndefined();
  });

  it('translateRowOut maps suspended→false via default', () => {
    const row = translateRowOut(adapter, 'tbl_customer', {
      fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
      fld_name: lit.text('Acme'),
      fld_status: lit.text('suspended'),
      fld_industry: lit.text('tech'),
    });
    expect(row['fld_active']).toEqual(lit.boolean(false));
  });

  it('translateRowOut maps inactive→false', () => {
    const row = translateRowOut(adapter, 'tbl_customer', {
      fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
      fld_name: lit.text('Acme'),
      fld_status: lit.text('inactive'),
    });
    expect(row['fld_active']).toEqual(lit.boolean(false));
  });

  it('select rewrites fld_name and fld_active to physical ids', () => {
    const consumer: Query = q.findMany('tbl_customer', {
      select: ['fld_name', 'fld_active'],
    });
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical.op).toBe('findMany');
    if (physical.op !== 'findMany') return;
    expect(physical.select).toEqual(['fld_name', 'fld_status']);
  });

  it('count filter rewrite', () => {
    const consumer: Query = q.count('tbl_customer', {
      filter: f.eq('fld_active', lit.boolean(true)),
    });
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical).toMatchObject({
      op: 'count',
      filter: { op: 'eq', field: 'fld_status', value: { type: 'text', value: 'active' } },
    });
  });

  it('delete passes expectedRevision', () => {
    const consumer: Query = {
      op: 'delete',
      table: 'tbl_customer' as never,
      id: lit.uuid('00000000-0000-4000-8000-000000000001'),
      expectedRevision: '7',
    };
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical).toMatchObject({ op: 'delete', expectedRevision: '7' });
  });

  it('rejects include rewrite', () => {
    const consumer: Query = q.findMany('tbl_customer', {
      include: [{ reference: 'ref_x' } as never],
    });
    expect(() => resolveQuery(adapter, consumer, opts)).toThrow(/include/i);
  });

  it('in-filter on active expands physical values', () => {
    const consumer: Query = q.findMany('tbl_customer', {
      filter: f.in('fld_active', [lit.boolean(true), lit.boolean(false)]),
    });
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical.op).toBe('findMany');
    if (physical.op !== 'findMany' || physical.filter?.op !== 'in') return;
    const vals = physical.filter.values.map((v) => (v.type === 'text' ? v.value : ''));
    expect(vals.sort()).toEqual(['active', 'inactive', 'suspended'].sort());
  });

  it('and-filter combines rewritten predicates', () => {
    const consumer: Query = q.findMany('tbl_customer', {
      filter: f.and(f.eq('fld_active', lit.boolean(true)), f.eq('fld_name', lit.text('Acme'))),
    });
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical.op).toBe('findMany');
    if (physical.op !== 'findMany') return;
    expect(physical.filter?.op).toBe('and');
  });

  it('update data contains exactly mapped physical fields', () => {
    const consumer: Query = q.update(
      'tbl_customer',
      lit.uuid('00000000-0000-4000-8000-000000000001'),
      { fld_active: lit.boolean(true) },
    );
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical.op).toBe('update');
    if (physical.op !== 'update') return;
    expect(Object.keys(physical.data)).toEqual(['fld_status']);
  });

  it('batch rewrites items', () => {
    const consumer: Query = {
      op: 'batch',
      items: [
        q.create('tbl_customer', {
          fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
          fld_name: lit.text('A'),
          fld_active: lit.boolean(true),
        }),
      ],
    };
    const physical = resolveQuery(adapter, consumer, opts);
    expect(physical.op).toBe('batch');
    if (physical.op !== 'batch') return;
    expect(physical.items[0]?.op).toBe('create');
  });
});
