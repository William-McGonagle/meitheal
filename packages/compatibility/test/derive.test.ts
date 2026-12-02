import { describe, expect, it } from 'vitest';
import { canonicalizeSchema, defineSchema, table, t } from '@meitheal/schema';
import { deriveAdapter, adapterDigest, inferCapabilities } from '../src/index.js';
import { activeStatusExplicit, fixtureAdapter, schemaV1, schemaV2 } from './fixture.js';

describe('deriveAdapter', () => {
  it('requires explicit mapping for boolean↔status', () => {
    const r = deriveAdapter(schemaV1(), schemaV2());
    expect(r.adapter).toBeUndefined();
    expect(
      r.requiredMappings.some(
        (m) => m.code === 'BOOLEAN_ENUM_MAPPING' || m.code === 'FIELD_REMOVED',
      ),
    ).toBe(true);
    expect(r.requiredMappings.some((m) => m.consumerFieldId === 'fld_active')).toBe(true);
  });

  it('derives rename of fld_name automatically', () => {
    const adapter = fixtureAdapter();
    const table = adapter.tables[0]!;
    const name = table.fields.find((f) => f.consumerFieldId === 'fld_name');
    expect(name?.mapping).toEqual({ kind: 'field', physicalFieldId: 'fld_name' });
  });

  it('derives identity for fld_id', () => {
    const adapter = fixtureAdapter();
    const id = adapter.tables[0]!.fields.find((f) => f.consumerFieldId === 'fld_id');
    expect(id?.mapping).toEqual({ kind: 'field', physicalFieldId: 'fld_id' });
  });

  it('accepts explicit boolean/status map and succeeds', () => {
    const r = deriveAdapter(schemaV1(), schemaV2(), { mappings: activeStatusExplicit });
    expect(r.adapter).toBeDefined();
    expect(r.requiredMappings).toEqual([]);
    const active = r.adapter!.tables[0]!.fields.find((f) => f.consumerFieldId === 'fld_active');
    expect(active?.mapping.kind).toBe('map');
    expect(active?.capabilities.writable).toBe(true);
    expect(active?.capabilities.sortable).toBe(false);
    expect(active?.capabilities.filterable).toBe(true);
  });

  it('treats nullable industry as automatic (no consumer mapping needed)', () => {
    const adapter = fixtureAdapter();
    const ids = adapter.tables[0]!.fields.map((f) => f.consumerFieldId);
    expect(ids).not.toContain('fld_industry');
    expect(ids.sort()).toEqual(['fld_active', 'fld_id', 'fld_name'].sort());
  });

  it('flags required physical addition without default', () => {
    const v1 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
        version: '1.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: { id: t.uuid({ id: 'fld_id' }) },
          }),
        },
      }),
    );
    const v2 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
        version: '2.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              code: t.text({ id: 'fld_code' }),
            },
          }),
        },
      }),
    );
    const r = deriveAdapter(v1, v2);
    expect(r.adapter).toBeUndefined();
    expect(r.requiredMappings.some((m) => m.code === 'REQUIRED_PHYSICAL_ADDITION')).toBe(true);
  });

  it('allows required physical addition when nullable', () => {
    const v1 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
        version: '1.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: { id: t.uuid({ id: 'fld_id' }) },
          }),
        },
      }),
    );
    const v2 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
        version: '2.0.0',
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
    const r = deriveAdapter(v1, v2);
    expect(r.adapter).toBeDefined();
    expect(r.requiredMappings).toEqual([]);
  });

  it('auto-derives integer→bigint cast', () => {
    const v1 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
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
        id: 'app.x',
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
    const r = deriveAdapter(v1, v2);
    expect(r.adapter).toBeDefined();
    const n = r.adapter!.tables[0]!.fields.find((f) => f.consumerFieldId === 'fld_n');
    expect(n?.mapping).toEqual({
      kind: 'cast',
      physicalFieldId: 'fld_n',
      from: 'integer',
      to: 'bigint',
    });
  });

  it('requires mapping for lossy text→integer', () => {
    const v1 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
        version: '1.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              n: t.text({ id: 'fld_n' }),
            },
          }),
        },
      }),
    );
    const v2 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
        version: '2.0.0',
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
    const r = deriveAdapter(v1, v2);
    expect(r.requiredMappings.some((m) => m.code === 'LOSSY_TYPE_CHANGE')).toBe(true);
  });

  it('requires mapping for removed consumer field', () => {
    const v1 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
        version: '1.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              gone: t.text({ id: 'fld_gone' }),
            },
          }),
        },
      }),
    );
    const v2 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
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
    const r = deriveAdapter(v1, v2);
    expect(r.requiredMappings.some((m) => m.code === 'FIELD_REMOVED')).toBe(true);
  });

  it('requires mapping for changed primary key', () => {
    const v1 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
        version: '1.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              code: t.text({ id: 'fld_code' }).unique(),
            },
          }),
        },
      }),
    );
    const v2 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
        version: '2.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_code'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              code: t.text({ id: 'fld_code' }).unique(),
            },
          }),
        },
      }),
    );
    const r = deriveAdapter(v1, v2);
    expect(r.requiredMappings.some((m) => m.code === 'PRIMARY_KEY_CHANGED')).toBe(true);
  });

  it('requires mapping for enum value changes', () => {
    const v1 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
        version: '1.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              s: t.enum({ id: 'fld_s', values: ['a', 'b'] }),
            },
          }),
        },
      }),
    );
    const v2 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
        version: '2.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              s: t.enum({ id: 'fld_s', values: ['a', 'c'] }),
            },
          }),
        },
      }),
    );
    const r = deriveAdapter(v1, v2);
    expect(r.requiredMappings.some((m) => m.code === 'ENUM_CHANGE')).toBe(true);
  });

  it('rejects invalid explicit mappings schema', () => {
    const r = deriveAdapter(schemaV1(), schemaV2(), {
      mappings: {
        fields: [
          {
            consumerTableId: '',
            consumerFieldId: 'x',
            mapping: { kind: 'field', physicalFieldId: 'y' },
          },
        ],
      },
    });
    expect(r.adapter).toBeUndefined();
    expect(r.diagnostics.some((d) => d.code === 'EXPLICIT_MAPPINGS_INVALID')).toBe(true);
  });

  it('rejects duplicate explicit mappings', () => {
    const r = deriveAdapter(schemaV1(), schemaV2(), {
      mappings: {
        fields: [...activeStatusExplicit.fields, ...activeStatusExplicit.fields],
      },
    });
    expect(r.diagnostics.some((d) => d.code === 'DUPLICATE_EXPLICIT_MAPPING')).toBe(true);
  });

  it('is deterministic: same inputs → identical digest', async () => {
    const a = fixtureAdapter();
    const b = fixtureAdapter();
    expect(await adapterDigest(a)).toBe(await adapterDigest(b));
  });

  it('infers map not sortable', () => {
    const caps = inferCapabilities({
      kind: 'map',
      physicalFieldId: 'fld_status',
      cases: [
        { from: { type: 'text', value: 'active' }, to: { type: 'boolean', value: true } },
        { from: { type: 'text', value: 'inactive' }, to: { type: 'boolean', value: false } },
      ],
    });
    expect(caps.sortable).toBe(false);
    expect(caps.writable).toBe(true);
  });

  it('infers non-bijective map as not writable', () => {
    const caps = inferCapabilities({
      kind: 'map',
      physicalFieldId: 'fld_status',
      cases: [
        { from: { type: 'text', value: 'a' }, to: { type: 'boolean', value: false } },
        { from: { type: 'text', value: 'b' }, to: { type: 'boolean', value: false } },
      ],
    });
    expect(caps.writable).toBe(false);
  });

  it('auto-derives integer→decimal with room', () => {
    const v1 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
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
        id: 'app.x',
        version: '2.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              n: t.decimal({ id: 'fld_n', precision: 20, scale: 2 }),
            },
          }),
        },
      }),
    );
    const r = deriveAdapter(v1, v2);
    expect(r.adapter).toBeDefined();
    const n = r.adapter!.tables[0]!.fields.find((f) => f.consumerFieldId === 'fld_n');
    expect(n?.mapping.kind).toBe('cast');
  });

  it('rejects decimal without room for integer cast auto-derive', () => {
    const v1 = canonicalizeSchema(
      defineSchema({
        id: 'app.x',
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
        id: 'app.x',
        version: '2.0.0',
        tables: {
          items: table('items', {
            id: 'tbl_item',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              n: t.decimal({ id: 'fld_n', precision: 5, scale: 2 }),
            },
          }),
        },
      }),
    );
    const r = deriveAdapter(v1, v2);
    expect(r.requiredMappings.some((m) => m.code === 'LOSSY_TYPE_CHANGE')).toBe(true);
  });
});
