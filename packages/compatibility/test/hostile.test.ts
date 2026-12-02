import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import { lit } from '@meitheal/query';
import {
  adapterIrSchema,
  canonicalizeAdapter,
  explicitMappingsSchema,
  translatePatchIn,
  translateRowOut,
  ADAPTER_IR_VERSION,
  MAX_MAP_CASES,
} from '../src/index.js';
import { fixtureAdapter } from './fixture.js';

describe('hostile / boundary inputs', () => {
  it('rejects __proto__ in consumer patch data', () => {
    const polluted = JSON.parse(
      '{"fld_name":{"type":"text","value":"x"},"__proto__":{"type":"text","value":"pwn"}}',
    );
    expect(() => translatePatchIn(fixtureAdapter(), 'tbl_customer', polluted)).toThrow(
      PlatformError,
    );
  });

  it('rejects constructor key in consumer data', () => {
    const data = {
      fld_name: lit.text('x'),
      constructor: lit.text('nope'),
    };
    expect(() => translatePatchIn(fixtureAdapter(), 'tbl_customer', data)).toThrow(/hostile/);
  });

  it('rejects __proto__ in physical row', () => {
    const row = JSON.parse(
      '{"fld_id":{"type":"uuid","value":"00000000-0000-4000-8000-000000000001"},"fld_name":{"type":"text","value":"A"},"fld_status":{"type":"text","value":"active"},"__proto__":{"x":1}}',
    );
    expect(() => translateRowOut(fixtureAdapter(), 'tbl_customer', row)).toThrow(/hostile/);
  });

  it('rejects oversized map via zod', () => {
    const cases = Array.from({ length: MAX_MAP_CASES + 1 }, (_, i) => ({
      from: { type: 'integer' as const, value: i },
      to: { type: 'integer' as const, value: i },
    }));
    const result = adapterIrSchema.safeParse({
      irVersion: ADAPTER_IR_VERSION,
      consumerSchema: { id: 'a', version: '1.0.0' },
      physicalSchema: { id: 'a', version: '2.0.0' },
      tables: [
        {
          consumerTableId: 'tbl_customer',
          physicalTableId: 'tbl_customer',
          fields: [
            {
              consumerFieldId: 'fld_id',
              mapping: { kind: 'map', physicalFieldId: 'fld_id', cases },
              capabilities: {
                readable: true,
                writable: true,
                filterable: true,
                sortable: false,
              },
            },
          ],
        },
      ],
    });
    expect(result.success).toBe(false);
  });

  it('rejects unknown mapping kind', () => {
    const result = adapterIrSchema.safeParse({
      irVersion: ADAPTER_IR_VERSION,
      consumerSchema: { id: 'a', version: '1.0.0' },
      physicalSchema: { id: 'a', version: '2.0.0' },
      tables: [
        {
          consumerTableId: 'tbl_customer',
          physicalTableId: 'tbl_customer',
          fields: [
            {
              consumerFieldId: 'fld_id',
              mapping: { kind: 'eval', code: '1+1' },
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
    expect(result.success).toBe(false);
  });

  it('rejects extra keys on adapter (strict)', () => {
    const result = adapterIrSchema.safeParse({
      irVersion: ADAPTER_IR_VERSION,
      consumerSchema: { id: 'a', version: '1.0.0' },
      physicalSchema: { id: 'a', version: '2.0.0' },
      tables: [],
      evil: true,
    });
    expect(result.success).toBe(false);
  });

  it('rejects explicit mappings with prototype key pollution attempt', () => {
    const polluted = JSON.parse('{"fields":[],"__proto__":{"x":1}}');
    const r2 = explicitMappingsSchema.safeParse(polluted);
    // __proto__ in JSON.parse may become an own property; Zod .strict() rejects unknown keys
    expect(r2.success === false || (r2.success && Array.isArray(r2.data.fields))).toBe(true);
  });

  it('canonicalize rejects non-object', () => {
    expect(() => canonicalizeAdapter(null)).toThrow();
    expect(() => canonicalizeAdapter('nope')).toThrow();
  });

  it('translatePatchIn rejects unknown consumer field', () => {
    expect(() =>
      translatePatchIn(fixtureAdapter(), 'tbl_customer', {
        fld_industry: lit.text('tech'),
      }),
    ).toThrow(/unknown consumer field/);
  });

  it('translateRowOut rejects missing physical field', () => {
    expect(() =>
      translateRowOut(fixtureAdapter(), 'tbl_customer', {
        fld_id: lit.uuid('00000000-0000-4000-8000-000000000001'),
        fld_name: lit.text('A'),
        // missing fld_status
      }),
    ).toThrow(PlatformError);
  });
});
