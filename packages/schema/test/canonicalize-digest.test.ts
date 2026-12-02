import { describe, expect, it } from 'vitest';
import {
  canonicalizeSchema,
  defineSchema,
  schemaDigest,
  table,
  t,
  validateSchemaIR,
} from '../src/index.js';
import { basicCustomers, irFrom } from './helpers.js';

describe('canonicalizeSchema + schemaDigest', () => {
  it('produces identical IR/digest when table and field declaration order differs', async () => {
    const a = defineSchema({
      id: 'app.demo',
      version: '1.0.0',
      tables: {
        alpha: table('alpha', {
          id: 'tbl_alpha',
          primaryKey: ['fld_a'],
          fields: {
            a: t.text({ id: 'fld_a' }),
            b: t.text({ id: 'fld_b' }),
          },
        }),
        beta: table('beta', {
          id: 'tbl_beta',
          primaryKey: ['fld_x'],
          fields: {
            x: t.integer({ id: 'fld_x' }),
          },
        }),
      },
    });
    const b = defineSchema({
      id: 'app.demo',
      version: '1.0.0',
      tables: {
        beta: table('beta', {
          id: 'tbl_beta',
          primaryKey: ['fld_x'],
          fields: {
            x: t.integer({ id: 'fld_x' }),
          },
        }),
        alpha: table('alpha', {
          id: 'tbl_alpha',
          primaryKey: ['fld_a'],
          fields: {
            b: t.text({ id: 'fld_b' }),
            a: t.text({ id: 'fld_a' }),
          },
        }),
      },
    });

    const irA = canonicalizeSchema(a);
    const irB = canonicalizeSchema(b);
    expect(irA.tables.map((t) => t.id)).toEqual(['tbl_alpha', 'tbl_beta']);
    expect(irA.tables[0]!.fields.map((f) => f.id)).toEqual(['fld_a', 'fld_b']);
    expect(await schemaDigest(irA)).toBe(await schemaDigest(irB));
  });

  it('changes digest when any semantic field property changes', async () => {
    const base = irFrom();
    const d0 = await schemaDigest(base);

    const renamed = canonicalizeSchema(
      defineSchema({
        id: 'crm.customers',
        version: '1.0.0',
        tables: {
          customers: table('customers', {
            id: 'tbl_customer',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
              name: t.text({ id: 'fld_name' }),
              email: t.text({ id: 'fld_email' }).nullable().unique(),
              balance: t.decimal({ id: 'fld_balance', precision: 19, scale: 4 }).default('0'),
              status: t
                .enum({ id: 'fld_status', values: ['active', 'inactive'] })
                .default('active'),
              active: t.boolean({ id: 'fld_active' }).default(true),
              count: t.integer({ id: 'fld_count' }).default(0),
              big: t.bigint({ id: 'fld_big' }).default('0'),
              meta: t.json({ id: 'fld_meta' }).nullable(),
              createdAt: t.timestamp({ id: 'fld_created' }).default('now'),
              birthday: t.date({ id: 'fld_birthday' }).nullable(),
              extra: t.text({ id: 'fld_extra' }).nullable(),
            },
            indexes: [{ id: 'idx_name', fields: ['fld_name'] }],
          }),
        },
      }),
    );
    expect(await schemaDigest(renamed)).not.toBe(d0);
  });

  it('preserves enum value order (order-sensitive)', async () => {
    const a = canonicalizeSchema(
      defineSchema({
        id: 'app.e',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_s'],
            fields: { s: t.enum({ id: 'fld_s', values: ['a', 'b', 'c'] }) },
          }),
        },
      }),
    );
    const b = canonicalizeSchema(
      defineSchema({
        id: 'app.e',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_s'],
            fields: { s: t.enum({ id: 'fld_s', values: ['c', 'b', 'a'] }) },
          }),
        },
      }),
    );
    expect(a.tables[0]!.fields[0]!.type).toEqual({ kind: 'enum', values: ['a', 'b', 'c'] });
    expect(await schemaDigest(a)).not.toBe(await schemaDigest(b));
  });

  it('preserves composite index column order', async () => {
    const a = canonicalizeSchema(
      defineSchema({
        id: 'app.i',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: {
              a: t.text({ id: 'fld_a' }),
              b: t.text({ id: 'fld_b' }),
            },
            indexes: [{ id: 'idx_ab', fields: ['fld_a', 'fld_b'] }],
          }),
        },
      }),
    );
    const b = canonicalizeSchema(
      defineSchema({
        id: 'app.i',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: {
              a: t.text({ id: 'fld_a' }),
              b: t.text({ id: 'fld_b' }),
            },
            indexes: [{ id: 'idx_ab', fields: ['fld_b', 'fld_a'] }],
          }),
        },
      }),
    );
    expect(a.tables[0]!.indexes[0]!.fieldIds).toEqual(['fld_a', 'fld_b']);
    expect(await schemaDigest(a)).not.toBe(await schemaDigest(b));
  });

  it('fills defaults: nullable=false, unique=false, onDelete=restrict', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.d',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_x'],
            fields: {
              x: t.text({ id: 'fld_x' }),
              y: t.uuid({ id: 'fld_y' }).references({ kind: 'platform-user' }),
            },
          }),
        },
      }),
    );
    const x = ir.tables[0]!.fields.find((f) => f.id === 'fld_x')!;
    const y = ir.tables[0]!.fields.find((f) => f.id === 'fld_y')!;
    expect(x.nullable).toBe(false);
    expect(x.unique).toBe(false);
    expect(y.references).toEqual({
      kind: 'platform-user',
      onDelete: 'restrict',
      cascadeRisky: false,
    });
  });

  it('validateSchemaIR accepts a basic schema', () => {
    const result = validateSchemaIR(irFrom(basicCustomers()));
    expect(result.ok).toBe(true);
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('rejects invalid schema id and version at defineSchema', () => {
    expect(() =>
      defineSchema({
        id: 'Not-Valid',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: { a: t.text({ id: 'fld_a' }) },
          }),
        },
      }),
    ).toThrow(/slug/);

    expect(() =>
      defineSchema({
        id: 'app.ok',
        version: 'v1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: { a: t.text({ id: 'fld_a' }) },
          }),
        },
      }),
    ).toThrow(/semver/);
  });

  it('requires table() key to match name', () => {
    expect(() =>
      defineSchema({
        id: 'app.ok',
        version: '1.0.0',
        tables: {
          wrong: table('right', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: { a: t.text({ id: 'fld_a' }) },
          }),
        },
      }),
    ).toThrow(/must match/);
  });
});
