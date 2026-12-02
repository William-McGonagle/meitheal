import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import { canonicalizeSchema, defineSchema, table, t } from '@meitheal/schema';
import { f, lit, q } from '@meitheal/query';
import {
  deriveAdapter,
  losslessCast,
  isAllowedCast,
  resolveQuery,
  translateRowOut,
  translatePatchIn,
  canonicalizeAdapter,
  ADAPTER_IR_VERSION,
  inferCapabilities,
  physicalFieldsOf,
} from '../src/index.js';

describe('losslessCast table', () => {
  it('allows integer→bigint', () => {
    expect(losslessCast({ kind: 'integer' }, { kind: 'bigint' })).toEqual({
      from: 'integer',
      to: 'bigint',
    });
  });

  it('rejects bigint→integer', () => {
    expect(losslessCast({ kind: 'bigint' }, { kind: 'integer' })).toBeUndefined();
  });

  it('allows uuid→text', () => {
    expect(losslessCast({ kind: 'uuid' }, { kind: 'text' })).toEqual({
      from: 'uuid',
      to: 'text',
    });
  });

  it('allows date→timestamp', () => {
    expect(losslessCast({ kind: 'date' }, { kind: 'timestamp' })).toEqual({
      from: 'date',
      to: 'timestamp',
    });
  });

  it('allows decimal widen', () => {
    expect(
      losslessCast(
        { kind: 'decimal', precision: 10, scale: 2 },
        { kind: 'decimal', precision: 19, scale: 4 },
      ),
    ).toEqual({ from: 'decimal(10,2)', to: 'decimal(19,4)' });
  });

  it('rejects decimal narrow', () => {
    expect(
      losslessCast(
        { kind: 'decimal', precision: 19, scale: 4 },
        { kind: 'decimal', precision: 10, scale: 2 },
      ),
    ).toBeUndefined();
  });

  it('rejects boolean→integer', () => {
    expect(losslessCast({ kind: 'boolean' }, { kind: 'integer' })).toBeUndefined();
  });

  it('rejects text→uuid', () => {
    expect(losslessCast({ kind: 'text' }, { kind: 'uuid' })).toBeUndefined();
  });

  it('isAllowedCast matches declared labels', () => {
    expect(isAllowedCast({ kind: 'integer' }, { kind: 'bigint' }, 'integer', 'bigint')).toBe(true);
    expect(isAllowedCast({ kind: 'integer' }, { kind: 'bigint' }, 'bigint', 'integer')).toBe(false);
  });

  it('allows enum→text', () => {
    expect(losslessCast({ kind: 'enum', values: ['a'] }, { kind: 'text' })).toEqual({
      from: 'enum',
      to: 'text',
    });
  });
});

describe('cast translate round-trip', () => {
  const v1 = canonicalizeSchema(
    defineSchema({
      id: 'app.cast',
      version: '1.0.0',
      tables: {
        items: table('items', {
          id: 'tbl_item',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }),
            n: t.integer({ id: 'fld_n' }),
          },
        }),
      },
    }),
  );
  const v2 = canonicalizeSchema(
    defineSchema({
      id: 'app.cast',
      version: '2.0.0',
      tables: {
        items: table('items', {
          id: 'tbl_item',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }),
            n: t.bigint({ id: 'fld_n' }),
          },
        }),
      },
    }),
  );
  const adapter = deriveAdapter(v1, v2).adapter!;
  const opts = { consumerSchema: v1, physicalSchema: v2 };

  it('write integer→bigint', () => {
    const patch = translatePatchIn(adapter, 'tbl_item', { fld_n: lit.integer(42) });
    expect(patch['fld_n']).toEqual({ type: 'bigint', value: '42' });
  });

  it('read bigint→integer', () => {
    const row = translateRowOut(adapter, 'tbl_item', {
      fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
      fld_n: lit.bigint('7'),
    });
    expect(row['fld_n']).toEqual(lit.integer(7));
  });

  it('rejects bigint that does not fit integer on read', () => {
    expect(() =>
      translateRowOut(adapter, 'tbl_item', {
        fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
        fld_n: lit.bigint('9007199254740993'),
      }),
    ).toThrow(PlatformError);
  });

  it('rewrites filter literal through cast', () => {
    const qy = q.findMany('tbl_item', { filter: f.eq('fld_n', lit.integer(3)) });
    const phys = resolveQuery(adapter, qy, opts);
    expect(phys).toMatchObject({
      filter: { op: 'eq', field: 'fld_n', value: { type: 'bigint', value: '3' } },
    });
  });

  it('allows sort through cast', () => {
    const qy = q.findMany('tbl_item', {
      orderBy: [{ field: 'fld_n', direction: 'desc' }],
    });
    const phys = resolveQuery(adapter, qy, opts);
    expect(phys).toMatchObject({
      orderBy: [{ field: 'fld_n', direction: 'desc' }],
    });
  });
});

describe('constant / default / coalesce mappings', () => {
  it('constant filter folds to true/false', () => {
    const adapter = canonicalizeAdapter({
      irVersion: ADAPTER_IR_VERSION,
      consumerSchema: { id: 'app.c', version: '1.0.0' },
      physicalSchema: { id: 'app.c', version: '2.0.0' },
      tables: [
        {
          consumerTableId: 'tbl_item',
          physicalTableId: 'tbl_item',
          fields: [
            {
              consumerFieldId: 'fld_id',
              mapping: { kind: 'field', physicalFieldId: 'fld_id' },
              capabilities: {
                readable: true,
                writable: true,
                filterable: true,
                sortable: true,
              },
            },
            {
              consumerFieldId: 'fld_flag',
              mapping: { kind: 'constant', value: { type: 'boolean', value: true } },
              capabilities: {
                readable: true,
                writable: false,
                filterable: true,
                sortable: false,
              },
            },
          ],
        },
      ],
    });
    const schema = canonicalizeSchema(
      defineSchema({
        id: 'app.c',
        version: '1.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              flag: t.boolean({ id: 'fld_flag' }),
            },
          }),
        },
      }),
    );
    // physical same shape without flag for filter fold test — use consumer as both for IR shape
    const opts = { consumerSchema: schema, physicalSchema: schema };
    const tFold = resolveQuery(
      adapter,
      q.findMany('tbl_item', { filter: f.eq('fld_flag', lit.boolean(true)) }),
      opts,
    );
    expect(tFold.op).toBe('findMany');
    if (tFold.op === 'findMany') expect(tFold.filter).toBeUndefined();

    const fFold = resolveQuery(
      adapter,
      q.findMany('tbl_item', { filter: f.eq('fld_flag', lit.boolean(false)) }),
      opts,
    );
    expect(fFold.op).toBe('findMany');
    if (fFold.op === 'findMany') {
      expect(fFold.filter?.op).toBe('and');
    }
  });

  it('default mapping coalesces null on read', () => {
    const adapter = canonicalizeAdapter({
      irVersion: ADAPTER_IR_VERSION,
      consumerSchema: { id: 'app.d', version: '1.0.0' },
      physicalSchema: { id: 'app.d', version: '2.0.0' },
      tables: [
        {
          consumerTableId: 'tbl_item',
          physicalTableId: 'tbl_item',
          fields: [
            {
              consumerFieldId: 'fld_id',
              mapping: { kind: 'field', physicalFieldId: 'fld_id' },
              capabilities: {
                readable: true,
                writable: true,
                filterable: true,
                sortable: true,
              },
            },
            {
              consumerFieldId: 'fld_note',
              mapping: {
                kind: 'default',
                physicalFieldId: 'fld_note',
                value: { type: 'text', value: 'n/a' },
              },
              capabilities: {
                readable: true,
                writable: true,
                filterable: true,
                sortable: true,
              },
            },
          ],
        },
      ],
    });
    const row = translateRowOut(adapter, 'tbl_item', {
      fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
      fld_note: lit.null(),
    });
    expect(row['fld_note']).toEqual(lit.text('n/a'));
  });

  it('coalesce reads first non-null', () => {
    const adapter = canonicalizeAdapter({
      irVersion: ADAPTER_IR_VERSION,
      consumerSchema: { id: 'app.k', version: '1.0.0' },
      physicalSchema: { id: 'app.k', version: '2.0.0' },
      tables: [
        {
          consumerTableId: 'tbl_item',
          physicalTableId: 'tbl_item',
          fields: [
            {
              consumerFieldId: 'fld_id',
              mapping: { kind: 'field', physicalFieldId: 'fld_id' },
              capabilities: {
                readable: true,
                writable: true,
                filterable: true,
                sortable: true,
              },
            },
            {
              consumerFieldId: 'fld_label',
              mapping: {
                kind: 'coalesce',
                physicalFieldIds: ['fld_a', 'fld_b'],
              },
              capabilities: {
                readable: true,
                writable: false,
                filterable: false,
                sortable: false,
              },
            },
          ],
        },
      ],
    });
    const row = translateRowOut(adapter, 'tbl_item', {
      fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
      fld_a: lit.null(),
      fld_b: lit.text('B'),
    });
    expect(row['fld_label']).toEqual(lit.text('B'));
  });

  it('coalesce is not writable', () => {
    expect(inferCapabilities({ kind: 'coalesce', physicalFieldIds: ['a', 'b'] }).writable).toBe(
      false,
    );
  });

  it('physicalFieldsOf covers all kinds', () => {
    expect(physicalFieldsOf({ kind: 'field', physicalFieldId: 'a' })).toEqual(['a']);
    expect(physicalFieldsOf({ kind: 'constant', value: { type: 'null' } })).toEqual([]);
    expect(physicalFieldsOf({ kind: 'coalesce', physicalFieldIds: ['a', 'b'] })).toEqual([
      'a',
      'b',
    ]);
  });
});

describe('removed field via constant explicit mapping', () => {
  it('can map removed field to constant', () => {
    const v1 = canonicalizeSchema(
      defineSchema({
        id: 'app.rm',
        version: '1.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              legacy: t.text({ id: 'fld_legacy' }),
            },
          }),
        },
      }),
    );
    const v2 = canonicalizeSchema(
      defineSchema({
        id: 'app.rm',
        version: '2.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: { id: t.uuid({ id: 'fld_id' }) },
          }),
        },
      }),
    );
    const r = deriveAdapter(v1, v2, {
      mappings: {
        fields: [
          {
            consumerTableId: 'tbl_item',
            consumerFieldId: 'fld_legacy',
            mapping: { kind: 'constant', value: { type: 'text', value: '' } },
          },
        ],
      },
    });
    expect(r.adapter).toBeDefined();
    const row = translateRowOut(r.adapter!, 'tbl_item', {
      fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
    });
    expect(row['fld_legacy']).toEqual(lit.text(''));
  });
});
