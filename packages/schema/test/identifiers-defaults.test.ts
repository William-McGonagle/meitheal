import { describe, expect, it } from 'vitest';
import {
  canonicalizeSchema,
  defineSchema,
  SchemaAuthoringError,
  table,
  t,
  validateSchemaIR,
} from '../src/index.js';

describe('identifiers', () => {
  it('rejects unicode table/field names', () => {
    expect(() =>
      table('cafés', {
        id: 'tbl_cafe',
        primaryKey: ['fld_a'],
        fields: { a: t.text({ id: 'fld_a' }) },
      }),
    ).toThrow(SchemaAuthoringError);

    expect(() =>
      canonicalizeSchema(
        defineSchema({
          id: 'app.x',
          version: '1.0.0',
          tables: {
            t: table('t', {
              id: 'tbl_t',
              primaryKey: ['fld_a'],
              fields: { ['naïve']: t.text({ id: 'fld_a' }) },
            }),
          },
        }),
      ),
    ).toThrow(/grammar|name/);
  });

  it('allows SQL keyword names (compilers quote) but rejects quotes and spaces', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.kw',
        version: '1.0.0',
        tables: {
          select: table('select', {
            id: 'tbl_select',
            primaryKey: ['fld_from'],
            fields: {
              from: t.text({ id: 'fld_from' }),
              where: t.text({ id: 'fld_where' }),
            },
          }),
        },
      }),
    );
    expect(ir.tables[0]!.name).toBe('select');

    expect(() =>
      table('has space', {
        id: 'tbl_t',
        primaryKey: ['fld_a'],
        fields: { a: t.text({ id: 'fld_a' }) },
      }),
    ).toThrow();
    expect(() =>
      table('has"quote', {
        id: 'tbl_t',
        primaryKey: ['fld_a'],
        fields: { a: t.text({ id: 'fld_a' }) },
      }),
    ).toThrow();
    expect(() =>
      table("has'quote", {
        id: 'tbl_t',
        primaryKey: ['fld_a'],
        fields: { a: t.text({ id: 'fld_a' }) },
      }),
    ).toThrow();
  });

  it('rejects empty and very long names', () => {
    expect(() =>
      table('', { id: 'tbl_t', primaryKey: ['fld_a'], fields: { a: t.text({ id: 'fld_a' }) } }),
    ).toThrow();
    const long = 'a'.repeat(64);
    expect(() =>
      table(long, { id: 'tbl_t', primaryKey: ['fld_a'], fields: { a: t.text({ id: 'fld_a' }) } }),
    ).toThrow();
    const ok = 'a'.repeat(63);
    expect(() =>
      table(ok, {
        id: 'tbl_okname',
        primaryKey: ['fld_a'],
        fields: { a: t.text({ id: 'fld_a' }) },
      }),
    ).not.toThrow();
  });

  it('rejects _platform_ reserved prefix on names and ids', () => {
    expect(() =>
      table('_platform_users', {
        id: 'tbl_users',
        primaryKey: ['fld_a'],
        fields: { a: t.text({ id: 'fld_a' }) },
      }),
    ).toThrow(/reserved/);

    expect(() => t.text({ id: 'fld__platform_x' })).toThrow(); // doesn't match grammar either

    expect(() =>
      canonicalizeSchema(
        defineSchema({
          id: 'app.r',
          version: '1.0.0',
          tables: {
            t: table('t', {
              id: 'tbl_t',
              primaryKey: ['fld_secret'],
              fields: { _platform_secret: t.text({ id: 'fld_secret' }) },
            }),
          },
        }),
      ),
    ).toThrow(/reserved/);
  });

  it('rejects bad stable id prefixes', () => {
    expect(() =>
      table('t', {
        id: 'bad_id',
        primaryKey: ['fld_a'],
        fields: { a: t.text({ id: 'fld_a' }) },
      }),
    ).toThrow(/grammar|tableId/);
    expect(() => t.text({ id: 'bad_field' })).toThrow();
  });
});

describe('invalid defaults', () => {
  function expectInvalidDefault(
    build: () => ReturnType<typeof defineSchema>,
    message?: RegExp,
  ): void {
    const ir = canonicalizeSchema(build());
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(false);
    const defs = result.diagnostics.filter((d) => d.code === 'INVALID_DEFAULT');
    expect(defs.length).toBeGreaterThan(0);
    if (message) expect(defs.some((d) => message.test(d.message))).toBe(true);
  }

  it('rejects decimal default with wrong scale', () => {
    expectInvalidDefault(
      () =>
        defineSchema({
          id: 'app.d',
          version: '1.0.0',
          tables: {
            t: table('t', {
              id: 'tbl_t',
              primaryKey: ['fld_id'],
              fields: {
                id: t.uuid({ id: 'fld_id' }),
                x: t.decimal({ id: 'fld_x', precision: 10, scale: 2 }).default('1.234'),
              },
            }),
          },
        }),
      /scale/,
    );
  });

  it('rejects non-canonical decimal default', () => {
    expectInvalidDefault(() =>
      defineSchema({
        id: 'app.d',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              x: t.decimal({ id: 'fld_x', precision: 10, scale: 2 }).default('1.20'),
            },
          }),
        },
      }),
    );
  });

  it('rejects enum default not in set', () => {
    expectInvalidDefault(
      () =>
        defineSchema({
          id: 'app.e',
          version: '1.0.0',
          tables: {
            t: table('t', {
              id: 'tbl_t',
              primaryKey: ['fld_s'],
              fields: {
                s: t.enum({ id: 'fld_s', values: ['a', 'b'] }).default('c'),
              },
            }),
          },
        }),
      /enum/,
    );
  });

  it('rejects bigint overflow default', () => {
    expectInvalidDefault(
      () =>
        defineSchema({
          id: 'app.b',
          version: '1.0.0',
          tables: {
            t: table('t', {
              id: 'tbl_t',
              primaryKey: ['fld_n'],
              fields: {
                n: t.bigint({ id: 'fld_n' }).default('9223372036854775808'),
              },
            }),
          },
        }),
      /bigint|64/,
    );
  });

  it('rejects bad uuid default', () => {
    expectInvalidDefault(
      () =>
        defineSchema({
          id: 'app.u',
          version: '1.0.0',
          tables: {
            t: table('t', {
              id: 'tbl_t',
              primaryKey: ['fld_id'],
              fields: {
                id: t.uuid({ id: 'fld_id' }).default('not-a-uuid'),
              },
            }),
          },
        }),
      /uuid/i,
    );
  });

  it('rejects generated uuid on non-uuid field', () => {
    expectInvalidDefault(() =>
      defineSchema({
        id: 'app.g',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_n'],
            fields: {
              n: t.text({ id: 'fld_n' }).default('uuid'),
            },
          }),
        },
      }),
    );
  });

  it('rejects generated now on text field', () => {
    expectInvalidDefault(() =>
      defineSchema({
        id: 'app.n',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_n'],
            fields: {
              n: t.text({ id: 'fld_n' }).default('now'),
            },
          }),
        },
      }),
    );
  });

  it('rejects integer default out of int32 range', () => {
    expectInvalidDefault(() =>
      defineSchema({
        id: 'app.i',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_n'],
            fields: {
              n: t.integer({ id: 'fld_n' }).default(2147483648),
            },
          }),
        },
      }),
    );
  });

  it('rejects bad timestamp default', () => {
    expectInvalidDefault(() =>
      defineSchema({
        id: 'app.ts',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_ts'],
            fields: {
              ts: t.timestamp({ id: 'fld_ts' }).default('2020-01-01T00:00:00Z'),
            },
          }),
        },
      }),
    );
  });

  it('accepts valid typed defaults including generated', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.ok',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }).default('uuid'),
              ts: t.timestamp({ id: 'fld_ts' }).default('now'),
              d: t.date({ id: 'fld_d' }).default('now'),
              u: t.uuid({ id: 'fld_u' }).default('550e8400-e29b-41d4-a716-446655440000'),
              bal: t.decimal({ id: 'fld_bal', precision: 5, scale: 2 }).default('12.5'),
            },
          }),
        },
      }),
    );
    expect(validateSchemaIR(ir).ok).toBe(true);
  });
});
