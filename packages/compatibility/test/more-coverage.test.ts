import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import { canonicalizeSchema, defineSchema, table, t } from '@meitheal/schema';
import { f, lit, q } from '@meitheal/query';
import {
  deriveAdapter,
  resolveQuery,
  translatePatchIn,
  translateRowOut,
  validateAdapterIR,
  adapterDigest,
  canonicalizeAdapter,
  ADAPTER_IR_VERSION,
} from '../src/index.js';
import { fixtureAdapter, schemaV1, schemaV2 } from './fixture.js';

describe('additional coverage', () => {
  it('uuid→text cast auto-derives', () => {
    const v1 = canonicalizeSchema(
      defineSchema({
        id: 'app.u',
        version: '1.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              ref: t.uuid({ id: 'fld_ref' }),
            },
          }),
        },
      }),
    );
    const v2 = canonicalizeSchema(
      defineSchema({
        id: 'app.u',
        version: '2.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              ref: t.text({ id: 'fld_ref' }),
            },
          }),
        },
      }),
    );
    const r = deriveAdapter(v1, v2);
    expect(r.adapter).toBeDefined();
    expect(
      r.adapter!.tables[0]!.fields.find((f) => f.consumerFieldId === 'fld_ref')?.mapping,
    ).toMatchObject({ kind: 'cast', from: 'uuid', to: 'text' });
  });

  it('date→timestamp cast auto-derives', () => {
    const v1 = canonicalizeSchema(
      defineSchema({
        id: 'app.dt',
        version: '1.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              d: t.date({ id: 'fld_d' }),
            },
          }),
        },
      }),
    );
    const v2 = canonicalizeSchema(
      defineSchema({
        id: 'app.dt',
        version: '2.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              d: t.timestamp({ id: 'fld_d' }),
            },
          }),
        },
      }),
    );
    const r = deriveAdapter(v1, v2);
    expect(r.adapter).toBeDefined();
    const m = r.adapter!.tables[0]!.fields.find((f) => f.consumerFieldId === 'fld_d')?.mapping;
    expect(m).toMatchObject({ kind: 'cast', from: 'date', to: 'timestamp' });
  });

  it('default filter eq expands to isNull or eq', () => {
    const adapter = canonicalizeAdapter({
      irVersion: ADAPTER_IR_VERSION,
      consumerSchema: { id: 'app.df', version: '1.0.0' },
      physicalSchema: { id: 'app.df', version: '2.0.0' },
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
    const schema = canonicalizeSchema(
      defineSchema({
        id: 'app.df',
        version: '1.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              note: t.text({ id: 'fld_note' }).nullable(),
            },
          }),
        },
      }),
    );
    const phys = resolveQuery(
      adapter,
      q.findMany('tbl_item', { filter: f.eq('fld_note', lit.text('n/a')) }),
      { consumerSchema: schema, physicalSchema: schema },
    );
    expect(phys.op).toBe('findMany');
    if (phys.op !== 'findMany') return;
    expect(phys.filter?.op).toBe('or');
  });

  it('translatePatchIn rejects write of constant mapping', () => {
    const adapter = canonicalizeAdapter({
      irVersion: ADAPTER_IR_VERSION,
      consumerSchema: { id: 'app.cw', version: '1.0.0' },
      physicalSchema: { id: 'app.cw', version: '2.0.0' },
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
              consumerFieldId: 'fld_legacy',
              mapping: { kind: 'constant', value: { type: 'text', value: '' } },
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
    expect(() => translatePatchIn(adapter, 'tbl_item', { fld_legacy: lit.text('x') })).toThrow(
      PlatformError,
    );
  });

  it('fixture digest is sha256 branded form', async () => {
    const d = await adapterDigest(fixtureAdapter());
    expect(d).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('validate warns on unmapped consumer fields', () => {
    const base = fixtureAdapter();
    const trimmed = {
      ...base,
      tables: [
        {
          ...base.tables[0]!,
          fields: base.tables[0]!.fields.filter((f) => f.consumerFieldId !== 'fld_name'),
        },
      ],
    };
    const r = validateAdapterIR(trimmed, schemaV1(), schemaV2());
    expect(r.diagnostics.some((d) => d.code === 'UNMAPPED_CONSUMER_FIELD')).toBe(true);
  });

  it('row out for unknown table fails', () => {
    expect(() => translateRowOut(fixtureAdapter(), 'tbl_nope', {})).toThrow();
  });

  it('schema id mismatch on derive', () => {
    const other = canonicalizeSchema(
      defineSchema({
        id: 'other.x',
        version: '2.0.0',
        tables: {
          customers: table('customers', {
            id: 'tbl_customer',
            primaryKey: ['fld_id'],
            fields: { id: t.uuid({ id: 'fld_id' }) },
          }),
        },
      }),
    );
    const r = deriveAdapter(schemaV1(), other);
    expect(r.diagnostics.some((d) => d.code === 'SCHEMA_ID_MISMATCH')).toBe(true);
  });
});
