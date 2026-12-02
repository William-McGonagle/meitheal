import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import { f, lit, q } from '@meitheal/query';
import {
  authorizeAdapted,
  authorizeConsumerFields,
  mapFieldSetToPhysical,
  requiredPhysicalFields,
  resolveQuery,
  rewriteRowPredicate,
  assertPhysicalFieldsAllowed,
} from '../src/index.js';
import { fixtureAdapter, schemaV1, schemaV2 } from './fixture.js';

const adapter = fixtureAdapter();
const opts = { consumerSchema: schemaV1(), physicalSchema: schemaV2() };

describe('permission lineage (05.04)', () => {
  it('mapFieldSetToPhysical expands active → status', () => {
    const phys = mapFieldSetToPhysical(adapter, 'tbl_customer', ['fld_active']);
    expect(phys).toEqual(['fld_status']);
  });

  it('mapFieldSetToPhysical expands name → name', () => {
    const phys = mapFieldSetToPhysical(adapter, 'tbl_customer', ['fld_name']);
    expect(phys).toEqual(['fld_name']);
  });

  it('denies consumer active when status is not allowed', () => {
    expect(() =>
      authorizeConsumerFields(adapter, 'tbl_customer', ['fld_active'], ['fld_id', 'fld_name']),
    ).toThrow(PlatformError);
    try {
      authorizeConsumerFields(adapter, 'tbl_customer', ['fld_active'], ['fld_id', 'fld_name']);
    } catch (e) {
      expect((e as PlatformError).code).toBe('PERMISSION_DENIED');
    }
  });

  it('allows consumer active when status is allowed', () => {
    const r = authorizeConsumerFields(
      adapter,
      'tbl_customer',
      ['fld_active'],
      ['fld_id', 'fld_name', 'fld_status'],
    );
    expect(r.requiredPhysicalFields).toEqual(['fld_status']);
  });

  it('denies filter on active when status denied (via rewritten query)', () => {
    const consumer = q.findMany('tbl_customer', {
      filter: f.eq('fld_active', lit.boolean(true)),
    });
    const rewritten = resolveQuery(adapter, consumer, opts);
    expect(() =>
      authorizeAdapted({
        adapter,
        consumerTableId: 'tbl_customer',
        rewrittenQuery: rewritten,
        allowedPhysicalFields: ['fld_id', 'fld_name'],
      }),
    ).toThrow(PlatformError);
  });

  it('denies select of active when status denied', () => {
    const consumer = q.findMany('tbl_customer', { select: ['fld_active'] });
    const rewritten = resolveQuery(adapter, consumer, opts);
    const required = requiredPhysicalFields(rewritten);
    expect(required).toContain('fld_status');
    expect(() => assertPhysicalFieldsAllowed(required, ['fld_name'])).toThrow(/denied/i);
  });

  it('allows all when field set is all', () => {
    const consumer = q.findMany('tbl_customer', {
      filter: f.eq('fld_active', lit.boolean(true)),
      select: ['fld_name', 'fld_active'],
    });
    const rewritten = resolveQuery(adapter, consumer, opts);
    const r = authorizeAdapted({
      adapter,
      consumerTableId: 'tbl_customer',
      rewrittenQuery: rewritten,
      allowedPhysicalFields: 'all',
    });
    expect(r.requiredPhysicalFields.length).toBeGreaterThan(0);
  });

  it('rewriteRowPredicate is identity (physical IDs)', () => {
    const pred = { op: 'eq' as const, field: 'fld_status', value: 'active' };
    expect(rewriteRowPredicate(adapter, 'tbl_customer', pred)).toEqual(pred);
  });

  it('requiredPhysicalFields collects filter+select', () => {
    const consumer = q.findMany('tbl_customer', {
      filter: f.eq('fld_name', lit.text('A')),
      select: ['fld_id'],
    });
    const rewritten = resolveQuery(adapter, consumer, opts);
    const req = requiredPhysicalFields(rewritten);
    expect(req.sort()).toEqual(['fld_id', 'fld_name'].sort());
  });

  it('create write lineage includes status', () => {
    const consumer = q.create('tbl_customer', {
      fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
      fld_name: lit.text('A'),
      fld_active: lit.boolean(true),
    });
    const rewritten = resolveQuery(adapter, consumer, opts);
    const req = requiredPhysicalFields(rewritten);
    expect(req).toContain('fld_status');
    expect(req).not.toContain('fld_active');
  });
});
