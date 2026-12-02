import { describe, expect, it } from 'vitest';
import {
  canonicalizeSchema,
  createRecordValidators,
  defineSchema,
  describeSchema,
  findTableByName,
  freezeDeep,
  isDeepFrozen,
  materializeDefaults,
  table,
  t,
} from '../src/index.js';
import { basicCustomers, irFrom } from './helpers.js';

describe('createRecordValidators', () => {
  const ir = irFrom(basicCustomers());
  const validators = createRecordValidators(ir);
  const customers = validators.tables['customers']!;

  it('accepts a valid record', () => {
    const row = {
      id: '550e8400-e29b-41d4-a716-446655440000',
      name: 'Acme',
      email: null,
      balance: '12.5',
      status: 'active',
      active: true,
      count: 1,
      big: '42',
      meta: null,
      createdAt: '2020-01-01T00:00:00.000Z',
      birthday: null,
    };
    expect(customers.record.parse(row)).toEqual(row);
  });

  it('rejects decimal exceeding precision/scale', () => {
    expect(() => customers.create.parse({ name: 'x', balance: '1.23456' })).toThrow();
    expect(() =>
      customers.create.parse({ name: 'x', balance: '123456789012345678.1234' }),
    ).toThrow();
  });

  it('rejects non-canonical decimal', () => {
    expect(() => customers.create.parse({ name: 'x', balance: '1.50' })).toThrow();
  });

  it('rejects bigint outside int64', () => {
    expect(() => customers.create.parse({ name: 'x', big: '9223372036854775808' })).toThrow();
    expect(
      (customers.create.parse({ name: 'x', big: '9223372036854775807' }) as { big: string }).big,
    ).toBe('9223372036854775807');
  });

  it('rejects integer outside int32', () => {
    expect(() => customers.create.parse({ name: 'x', count: 2147483648 })).toThrow();
  });

  it('rejects bad timestamp formats', () => {
    expect(() =>
      customers.create.parse({ name: 'x', createdAt: '2020-01-01T00:00:00Z' }),
    ).toThrow();
    expect(() =>
      customers.create.parse({ name: 'x', createdAt: '2020-01-01T00:00:00.000+00:00' }),
    ).toThrow();
  });

  it('accepts create with omitted defaulted fields', () => {
    const parsed = customers.create.parse({ name: 'Acme' });
    expect(parsed).toEqual({ name: 'Acme' });
  });

  it('rejects create missing required field without default', () => {
    expect(() => customers.create.parse({})).toThrow();
  });

  it('patch allows partial and null for nullable fields', () => {
    expect(customers.patch.parse({ email: null })).toEqual({ email: null });
    expect(customers.patch.parse({ name: 'x' })).toEqual({ name: 'x' });
    expect(() => customers.patch.parse({ name: null })).toThrow();
  });

  it('rejects invalid enum and uuid', () => {
    expect(() => customers.create.parse({ name: 'x', status: 'nope' })).toThrow();
    expect(() => customers.create.parse({ name: 'x', id: 'bad' })).toThrow();
  });

  it('validates date wire format', () => {
    expect(customers.create.parse({ name: 'x', birthday: '2020-02-29' })).toMatchObject({
      birthday: '2020-02-29',
    });
    expect(() => customers.create.parse({ name: 'x', birthday: '2020-02-30' })).toThrow();
  });
});

describe('describeSchema', () => {
  it('emits type metadata suitable for typegen', () => {
    const meta = describeSchema(irFrom());
    expect(meta.id).toBe('crm.customers');
    expect(meta.tables['customers']!.fields['balance']).toMatchObject({
      wireType: 'decimal',
      tsType: 'string',
      precision: 19,
      scale: 4,
      hasDefault: true,
    });
    expect(meta.tables['customers']!.fields['status']!.enumValues).toEqual(['active', 'inactive']);
  });

  it('includes reference metadata', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.r',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_u'],
            fields: {
              u: t.uuid({ id: 'fld_u' }).references({ kind: 'platform-user' }),
            },
          }),
        },
      }),
    );
    const meta = describeSchema(ir);
    expect(meta.tables['t']!.fields['u']!.references).toMatchObject({
      kind: 'platform-user',
      onDelete: 'restrict',
    });
  });
});

describe('materializeDefaults', () => {
  it('uses provider for uuid/now and does not invent them', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.m',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }).default('uuid'),
              name: t.text({ id: 'fld_name' }).default('anon'),
              ts: t.timestamp({ id: 'fld_ts' }).default('now'),
              d: t.date({ id: 'fld_d' }).default('now'),
            },
          }),
        },
      }),
    );
    const tableIr = findTableByName(ir, 't')!;
    let uuidCalls = 0;
    let nowCalls = 0;
    const out = materializeDefaults(
      tableIr,
      { name: 'Bob' },
      {
        provider: {
          uuid: () => {
            uuidCalls += 1;
            return '11111111-1111-4111-8111-111111111111';
          },
          now: () => {
            nowCalls += 1;
            return '2024-06-01T12:00:00.000Z';
          },
        },
      },
    );
    expect(out).toEqual({
      name: 'Bob',
      id: '11111111-1111-4111-8111-111111111111',
      ts: '2024-06-01T12:00:00.000Z',
      d: '2024-06-01',
    });
    expect(uuidCalls).toBe(1);
    expect(nowCalls).toBe(2);
  });

  it('does not overwrite provided input keys', () => {
    const ir = irFrom();
    const tableIr = findTableByName(ir, 'customers')!;
    const out = materializeDefaults(
      tableIr,
      { name: 'x', status: 'inactive' },
      {
        provider: {
          uuid: () => '00000000-0000-4000-8000-000000000000',
          now: () => '2020-01-01T00:00:00.000Z',
        },
      },
    );
    expect(out['status']).toBe('inactive');
  });
});

describe('immutability / freezeDeep', () => {
  it('deep-freezes published IR and proves mutation fails in strict mode', () => {
    const ir = irFrom();
    expect(isDeepFrozen(ir)).toBe(true);
    expect(Object.isFrozen(ir)).toBe(true);
    expect(Object.isFrozen(ir.tables)).toBe(true);
    expect(Object.isFrozen(ir.tables[0])).toBe(true);
    expect(Object.isFrozen(ir.tables[0]!.fields[0])).toBe(true);

    expect(() => {
      (ir as { version: string }).version = '9.9.9';
    }).toThrow(TypeError);

    expect(() => {
      (ir.tables as unknown as unknown[]).push({});
    }).toThrow(TypeError);
  });

  it('freezeDeep freezes nested plain objects', () => {
    const obj = { a: { b: [1, { c: 2 }] } };
    freezeDeep(obj);
    expect(isDeepFrozen(obj)).toBe(true);
    expect(() => {
      (obj.a.b[1] as { c: number }).c = 3;
    }).toThrow(TypeError);
  });
});
