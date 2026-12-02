import { describe, expect, it } from 'vitest';
import {
  adapterDigest,
  canonicalizeAdapter,
  validateAdapterIR,
  ADAPTER_IR_VERSION,
  type AdapterIR,
} from '../src/index.js';
import { fixtureAdapter, schemaV1, schemaV2 } from './fixture.js';

describe('validateAdapterIR + canonicalize', () => {
  it('accepts the fixture adapter', () => {
    const r = validateAdapterIR(fixtureAdapter(), schemaV1(), schemaV2());
    expect(r.ok).toBe(true);
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('rejects unknown consumer field id', () => {
    const base = fixtureAdapter();
    const bad: AdapterIR = {
      ...base,
      tables: [
        {
          ...base.tables[0]!,
          fields: [
            ...base.tables[0]!.fields,
            {
              consumerFieldId: 'fld_nope',
              mapping: { kind: 'field', physicalFieldId: 'fld_name' },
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
    };
    const r = validateAdapterIR(bad, schemaV1(), schemaV2());
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'UNKNOWN_CONSUMER_FIELD')).toBe(true);
  });

  it('rejects unknown physical field id', () => {
    const base = fixtureAdapter();
    const fields = base.tables[0]!.fields.map((f) =>
      f.consumerFieldId === 'fld_name'
        ? {
            ...f,
            mapping: { kind: 'field' as const, physicalFieldId: 'fld_missing' },
          }
        : f,
    );
    const bad: AdapterIR = {
      ...base,
      tables: [{ ...base.tables[0]!, fields }],
    };
    const r = validateAdapterIR(bad, schemaV1(), schemaV2());
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'UNKNOWN_PHYSICAL_FIELD')).toBe(true);
  });

  it('rejects non-bijective write map with writable=true', () => {
    const base = fixtureAdapter();
    const fields = base.tables[0]!.fields.map((f) =>
      f.consumerFieldId === 'fld_active'
        ? {
            ...f,
            mapping: {
              kind: 'map' as const,
              physicalFieldId: 'fld_status',
              cases: [
                {
                  from: { type: 'text' as const, value: 'a' },
                  to: { type: 'boolean' as const, value: false },
                },
                {
                  from: { type: 'text' as const, value: 'b' },
                  to: { type: 'boolean' as const, value: false },
                },
              ],
            },
            capabilities: {
              readable: true,
              writable: true,
              filterable: true,
              sortable: false,
            },
          }
        : f,
    );
    const bad: AdapterIR = {
      ...base,
      tables: [{ ...base.tables[0]!, fields }],
    };
    const r = validateAdapterIR(bad, schemaV1(), schemaV2());
    expect(r.ok).toBe(false);
    expect(
      r.diagnostics.some(
        (d) => d.code === 'NON_BIJECTIVE_WRITE_MAP' || d.code === 'CAPABILITY_OVERCLAIM',
      ),
    ).toBe(true);
  });

  it('rejects duplicate consumer field mappings', () => {
    const base = fixtureAdapter();
    const name = base.tables[0]!.fields.find((f) => f.consumerFieldId === 'fld_name')!;
    const bad: AdapterIR = {
      ...base,
      tables: [
        {
          ...base.tables[0]!,
          fields: [...base.tables[0]!.fields, { ...name }],
        },
      ],
    };
    const r = validateAdapterIR(bad, schemaV1(), schemaV2());
    expect(r.diagnostics.some((d) => d.code === 'DUPLICATE_CONSUMER_FIELD')).toBe(true);
  });

  it('rejects identity mapping across incompatible types', () => {
    const base = fixtureAdapter();
    const fields = base.tables[0]!.fields.map((f) =>
      f.consumerFieldId === 'fld_name'
        ? {
            ...f,
            mapping: { kind: 'field' as const, physicalFieldId: 'fld_status' },
          }
        : f,
    );
    const bad: AdapterIR = {
      ...base,
      tables: [{ ...base.tables[0]!, fields }],
    };
    const r = validateAdapterIR(bad, schemaV1(), schemaV2());
    expect(r.diagnostics.some((d) => d.code === 'TYPE_INCOMPATIBLE')).toBe(true);
  });

  it('rejects lossy cast claim', () => {
    const base = fixtureAdapter();
    const fields = base.tables[0]!.fields.map((f) =>
      f.consumerFieldId === 'fld_name'
        ? {
            ...f,
            mapping: {
              kind: 'cast' as const,
              physicalFieldId: 'fld_name',
              from: 'text',
              to: 'integer',
            },
          }
        : f,
    );
    const bad: AdapterIR = {
      ...base,
      tables: [{ ...base.tables[0]!, fields }],
    };
    const r = validateAdapterIR(bad, schemaV1(), schemaV2());
    expect(r.diagnostics.some((d) => d.code === 'CAST_NOT_LOSSLESS')).toBe(true);
  });

  it('rejects schema version mismatch', () => {
    const base = fixtureAdapter();
    const bad: AdapterIR = {
      ...base,
      consumerSchema: { ...base.consumerSchema, version: '9.9.9' },
    };
    const r = validateAdapterIR(bad, schemaV1(), schemaV2());
    expect(r.diagnostics.some((d) => d.code === 'CONSUMER_SCHEMA_VERSION_MISMATCH')).toBe(true);
  });

  it('canonicalize sorts tables and fields', () => {
    const raw = {
      irVersion: ADAPTER_IR_VERSION,
      consumerSchema: { id: 'crm.customers', version: '1.0.0' },
      physicalSchema: { id: 'crm.customers', version: '2.0.0' },
      tables: [
        {
          consumerTableId: 'tbl_customer',
          physicalTableId: 'tbl_customer',
          fields: [
            {
              consumerFieldId: 'fld_name',
              mapping: { kind: 'field', physicalFieldId: 'fld_name' },
              capabilities: {
                readable: true,
                writable: true,
                filterable: true,
                sortable: true,
              },
            },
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
          ],
        },
      ],
    };
    const c = canonicalizeAdapter(raw);
    expect(c.tables[0]!.fields.map((f) => f.consumerFieldId)).toEqual(['fld_id', 'fld_name']);
  });

  it('digest stable across field declaration order', async () => {
    const a = canonicalizeAdapter({
      irVersion: ADAPTER_IR_VERSION,
      consumerSchema: { id: 'crm.customers', version: '1.0.0' },
      physicalSchema: { id: 'crm.customers', version: '2.0.0' },
      tables: [
        {
          consumerTableId: 'tbl_customer',
          physicalTableId: 'tbl_customer',
          fields: [
            {
              consumerFieldId: 'fld_name',
              mapping: { kind: 'field', physicalFieldId: 'fld_name' },
              capabilities: {
                readable: true,
                writable: true,
                filterable: true,
                sortable: true,
              },
            },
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
          ],
        },
      ],
    });
    const b = canonicalizeAdapter({
      irVersion: ADAPTER_IR_VERSION,
      consumerSchema: { id: 'crm.customers', version: '1.0.0' },
      physicalSchema: { id: 'crm.customers', version: '2.0.0' },
      tables: [
        {
          consumerTableId: 'tbl_customer',
          physicalTableId: 'tbl_customer',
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
              consumerFieldId: 'fld_name',
              mapping: { kind: 'field', physicalFieldId: 'fld_name' },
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
    expect(await adapterDigest(a)).toBe(await adapterDigest(b));
  });

  it('deep-freezes canonical adapter', () => {
    const a = fixtureAdapter();
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.tables)).toBe(true);
  });

  it('collects multiple diagnostics at once', () => {
    const bad = {
      irVersion: ADAPTER_IR_VERSION,
      consumerSchema: { id: 'wrong', version: '0.0.0' },
      physicalSchema: { id: 'also-wrong', version: '0.0.0' },
      tables: [
        {
          consumerTableId: 'tbl_nope',
          physicalTableId: 'tbl_nope',
          fields: [],
        },
      ],
    };
    const r = validateAdapterIR(bad, schemaV1(), schemaV2());
    expect(r.ok).toBe(false);
    expect(r.diagnostics.length).toBeGreaterThan(2);
  });

  it('rejects duplicate map from cases', () => {
    const base = fixtureAdapter();
    const fields = base.tables[0]!.fields.map((f) =>
      f.consumerFieldId === 'fld_active'
        ? {
            ...f,
            mapping: {
              kind: 'map' as const,
              physicalFieldId: 'fld_status',
              cases: [
                {
                  from: { type: 'text' as const, value: 'active' },
                  to: { type: 'boolean' as const, value: true },
                },
                {
                  from: { type: 'text' as const, value: 'active' },
                  to: { type: 'boolean' as const, value: false },
                },
              ],
            },
            capabilities: {
              readable: true,
              writable: true,
              filterable: true,
              sortable: false,
            },
          }
        : f,
    );
    const bad: AdapterIR = {
      ...base,
      tables: [{ ...base.tables[0]!, fields }],
    };
    const r = validateAdapterIR(bad, schemaV1(), schemaV2());
    expect(r.diagnostics.some((d) => d.code === 'DUPLICATE_MAP_CASE')).toBe(true);
  });
});
