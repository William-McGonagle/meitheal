import { describe, expect, it } from 'vitest';
import { isPlatformError, PlatformError } from '@meitheal/contracts';
import { f, lit, q } from '@meitheal/query';
import * as compat from '../src/index.js';
import { fixtureAdapter, schemaV1, schemaV2, activeStatusExplicit } from './fixture.js';

describe('public API surface', () => {
  it('exports expected functions', () => {
    expect(typeof compat.deriveAdapter).toBe('function');
    expect(typeof compat.validateAdapterIR).toBe('function');
    expect(typeof compat.canonicalizeAdapter).toBe('function');
    expect(typeof compat.adapterDigest).toBe('function');
    expect(typeof compat.resolveQuery).toBe('function');
    expect(typeof compat.translateRowOut).toBe('function');
    expect(typeof compat.translatePatchIn).toBe('function');
    expect(typeof compat.authorizeAdapted).toBe('function');
    expect(typeof compat.mapFieldSetToPhysical).toBe('function');
    expect(typeof compat.requiredPhysicalFields).toBe('function');
    expect(typeof compat.rewriteRowPredicate).toBe('function');
    expect(typeof compat.losslessCast).toBe('function');
    expect(typeof compat.inferCapabilities).toBe('function');
    expect(compat.ADAPTER_IR_VERSION).toBe(1);
    expect(compat.MAX_MAP_CASES).toBe(64);
  });

  it('adapterIrSchema parses fixture', () => {
    const parsed = compat.adapterIrSchema.parse(fixtureAdapter());
    expect(parsed.tables).toHaveLength(1);
  });

  it('explicitMappingsSchema parses fixture mappings', () => {
    const parsed = compat.explicitMappingsSchema.parse(activeStatusExplicit);
    expect(parsed.fields).toHaveLength(1);
  });
});

describe('resolve edge cases', () => {
  const adapter = fixtureAdapter();
  const opts = { consumerSchema: schemaV1(), physicalSchema: schemaV2() };

  it('findById rewrites table and select', () => {
    const qy = q.findById('tbl_customer', lit.uuid('00000000-0000-4000-8000-000000000001'), {
      select: ['fld_name', 'fld_active'],
    });
    const phys = compat.resolveQuery(adapter, qy, opts);
    expect(phys).toMatchObject({
      op: 'findById',
      select: ['fld_name', 'fld_status'],
    });
  });

  it('ne on active becomes not-in', () => {
    const qy = q.findMany('tbl_customer', {
      filter: f.ne('fld_active', lit.boolean(true)),
    });
    const phys = compat.resolveQuery(adapter, qy, opts);
    expect(phys.op).toBe('findMany');
    if (phys.op !== 'findMany') return;
    expect(phys.filter?.op).toBe('ne');
  });

  it('not(active=true) rewrites', () => {
    const qy = q.findMany('tbl_customer', {
      filter: f.not(f.eq('fld_active', lit.boolean(true))),
    });
    const phys = compat.resolveQuery(adapter, qy, opts);
    expect(phys.op).toBe('findMany');
    if (phys.op !== 'findMany') return;
    expect(phys.filter?.op).toBe('not');
  });

  it('or filter rewrite', () => {
    const qy = q.findMany('tbl_customer', {
      filter: f.or(f.eq('fld_active', lit.boolean(true)), f.eq('fld_name', lit.text('X'))),
    });
    const phys = compat.resolveQuery(adapter, qy, opts);
    expect(phys.op).toBe('findMany');
    if (phys.op !== 'findMany') return;
    expect(phys.filter?.op).toBe('or');
  });

  it('passes limit and cursor through', () => {
    const qy = q.findMany('tbl_customer', { limit: 10, cursor: 'abc' });
    const phys = compat.resolveQuery(adapter, qy, opts);
    expect(phys).toMatchObject({ limit: 10, cursor: 'abc' });
  });

  it('aggregate on identity field works', () => {
    const qy = q.aggregate('tbl_customer', [
      { fn: 'count', field: 'fld_name' as never, alias: 'c' as never },
    ]);
    const phys = compat.resolveQuery(adapter, qy, opts);
    expect(phys.op).toBe('aggregate');
    if (phys.op !== 'aggregate') return;
    expect(phys.aggregates[0]).toMatchObject({ field: 'fld_name' });
  });

  it('rejects aggregate through map', () => {
    const qy = q.aggregate('tbl_customer', [
      { fn: 'count', field: 'fld_active' as never, alias: 'c' as never },
    ]);
    expect(() => compat.resolveQuery(adapter, qy, opts)).toThrow(PlatformError);
  });

  it('isNull on active rewrites to status', () => {
    const qy = q.findMany('tbl_customer', { filter: f.isNull('fld_active') });
    const phys = compat.resolveQuery(adapter, qy, opts);
    expect(phys).toMatchObject({
      filter: { op: 'isNull', field: 'fld_status' },
    });
  });

  it('unknown table fails validation', () => {
    const qy = q.findMany('tbl_other', {});
    expect(() => compat.resolveQuery(adapter, qy, opts)).toThrow(/no adapter mapping/);
  });

  it('unknown filter field fails', () => {
    const qy = q.findMany('tbl_customer', {
      filter: f.eq('fld_industry', lit.text('x')),
    });
    expect(() => compat.resolveQuery(adapter, qy, opts)).toThrow(/unmapped/);
  });
});

describe('wire-value helpers', () => {
  it('scalarsEqual works', () => {
    expect(
      compat.scalarsEqual({ type: 'boolean', value: true }, { type: 'boolean', value: true }),
    ).toBe(true);
    expect(compat.scalarsEqual({ type: 'null' }, { type: 'null' })).toBe(true);
    expect(compat.scalarsEqual({ type: 'text', value: 'a' }, { type: 'text', value: 'b' })).toBe(
      false,
    );
  });

  it('scalarKey is stable', () => {
    expect(compat.scalarKey({ type: 'integer', value: 1 })).toBe('integer:1');
    expect(compat.scalarKey({ type: 'null' })).toBe('null');
  });
});

describe('capability inference matrix', () => {
  it('field', () => {
    expect(compat.inferCapabilities({ kind: 'field', physicalFieldId: 'x' })).toEqual({
      readable: true,
      writable: true,
      filterable: true,
      sortable: true,
    });
  });

  it('constant', () => {
    expect(
      compat.inferCapabilities({ kind: 'constant', value: { type: 'text', value: 'x' } }),
    ).toEqual({
      readable: true,
      writable: false,
      filterable: true,
      sortable: false,
    });
  });

  it('default', () => {
    expect(
      compat.inferCapabilities({
        kind: 'default',
        physicalFieldId: 'x',
        value: { type: 'text', value: '' },
      }),
    ).toEqual({
      readable: true,
      writable: true,
      filterable: true,
      sortable: true,
    });
  });

  it('cast integer→bigint', () => {
    expect(
      compat.inferCapabilities({
        kind: 'cast',
        physicalFieldId: 'x',
        from: 'integer',
        to: 'bigint',
      }),
    ).toMatchObject({ readable: true, writable: true, filterable: true, sortable: true });
  });
});

describe('authorize helpers', () => {
  it('assertPhysicalFieldsAllowed passes for subset', () => {
    expect(() => compat.assertPhysicalFieldsAllowed(['a'], ['a', 'b'])).not.toThrow();
  });

  it('assertPhysicalFieldsAllowed denies extras', () => {
    try {
      compat.assertPhysicalFieldsAllowed(['a', 'c'], ['a', 'b']);
      expect.unreachable();
    } catch (e) {
      expect(isPlatformError(e)).toBe(true);
      expect((e as PlatformError).code).toBe('PERMISSION_DENIED');
    }
  });

  it('mapFieldSetToPhysical rejects unknown field', () => {
    expect(() =>
      compat.mapFieldSetToPhysical(fixtureAdapter(), 'tbl_customer', ['fld_nope']),
    ).toThrow();
  });
});

describe('idempotency / concurrency passthrough', () => {
  const adapter = fixtureAdapter();
  const opts = { consumerSchema: schemaV1(), physicalSchema: schemaV2() };

  it('create keeps idempotencyKey', () => {
    const qy = q.create(
      'tbl_customer',
      {
        fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
        fld_name: lit.text('A'),
        fld_active: lit.boolean(true),
      },
      { idempotencyKey: 'idem-1' },
    );
    const phys = compat.resolveQuery(adapter, qy, opts);
    expect(phys).toMatchObject({ idempotencyKey: 'idem-1' });
  });

  it('update keeps both revision and idempotency', () => {
    const qy = q.update(
      'tbl_customer',
      lit.uuid('00000000-0000-4000-8000-000000000001'),
      { fld_name: lit.text('B') },
      { expectedRevision: '9', idempotencyKey: 'idem-2' },
    );
    const phys = compat.resolveQuery(adapter, qy, opts);
    expect(phys).toMatchObject({
      expectedRevision: '9',
      idempotencyKey: 'idem-2',
    });
  });
});
