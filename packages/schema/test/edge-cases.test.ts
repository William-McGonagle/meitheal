import { describe, expect, it } from 'vitest';
import {
  canonicalizeSchema,
  createRecordValidators,
  defineSchema,
  diffSchemas,
  schemaDigest,
  table,
  t,
  validateSchemaIR,
} from '../src/index.js';

describe('edge cases', () => {
  it('digest changes when version changes', async () => {
    const a = canonicalizeSchema(
      defineSchema({
        id: 'app.v',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: { a: t.text({ id: 'fld_a' }) },
          }),
        },
      }),
    );
    const b = canonicalizeSchema(
      defineSchema({
        id: 'app.v',
        version: '1.0.1',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: { a: t.text({ id: 'fld_a' }) },
          }),
        },
      }),
    );
    expect(await schemaDigest(a)).not.toBe(await schemaDigest(b));
  });

  it('digest changes when nullability changes', async () => {
    const a = canonicalizeSchema(
      defineSchema({
        id: 'app.n',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              a: t.text({ id: 'fld_a' }),
            },
          }),
        },
      }),
    );
    const b = canonicalizeSchema(
      defineSchema({
        id: 'app.n',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              a: t.text({ id: 'fld_a' }).nullable(),
            },
          }),
        },
      }),
    );
    expect(await schemaDigest(a)).not.toBe(await schemaDigest(b));
  });

  it('nullability widen is safe / minor', () => {
    const prev = canonicalizeSchema(
      defineSchema({
        id: 'app.nw',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              a: t.text({ id: 'fld_a' }),
            },
          }),
        },
      }),
    );
    const next = canonicalizeSchema(
      defineSchema({
        id: 'app.nw',
        version: '1.1.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              a: t.text({ id: 'fld_a' }).nullable(),
            },
          }),
        },
      }),
    );
    const diff = diffSchemas(prev, next);
    expect(diff.changes.find((c) => c.code === 'NULLABILITY_WIDEN')?.classification).toBe('safe');
    expect(diff.suggestedBump).toBe('minor');
  });

  it('decimal narrow is breaking', () => {
    const prev = canonicalizeSchema(
      defineSchema({
        id: 'app.dn',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              a: t.decimal({ id: 'fld_a', precision: 10, scale: 4 }),
            },
          }),
        },
      }),
    );
    const next = canonicalizeSchema(
      defineSchema({
        id: 'app.dn',
        version: '2.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              a: t.decimal({ id: 'fld_a', precision: 8, scale: 2 }),
            },
          }),
        },
      }),
    );
    expect(
      diffSchemas(prev, next).changes.find((c) => c.code === 'DECIMAL_NARROW')?.classification,
    ).toBe('breaking');
  });

  it('self-referential same-db ref is a cycle warning but ok', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.self',
        version: '1.0.0',
        tables: {
          nodes: table('nodes', {
            id: 'tbl_node',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              parentId: t
                .uuid({ id: 'fld_parent' })
                .nullable()
                .references({ kind: 'same-db', tableId: 'tbl_node', onDelete: 'set-null' }),
            },
          }),
        },
      }),
    );
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(true);
    expect(result.diagnostics.some((d) => d.code === 'REFERENCE_CYCLE')).toBe(true);
  });

  it('record validator rejects unknown keys (strict)', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.strict',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: { a: t.text({ id: 'fld_a' }) },
          }),
        },
      }),
    );
    const v = createRecordValidators(ir).tables['t']!;
    expect(() => v.record.parse({ a: 'x', extra: 1 })).toThrow();
  });

  it('accepts zero decimal with various precision', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.zero',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              a: t.decimal({ id: 'fld_a', precision: 5, scale: 2 }).default('0'),
            },
          }),
        },
      }),
    );
    expect(validateSchemaIR(ir).ok).toBe(true);
    const v = createRecordValidators(ir).tables['t']!;
    expect(v.create.parse({ id: '00000000-0000-4000-8000-000000000001', a: '0' })).toEqual({
      id: '00000000-0000-4000-8000-000000000001',
      a: '0',
    });
  });

  it('IR contains no function values (JSON round-trip stable)', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.json',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: {
              a: t.text({ id: 'fld_a' }).default('x'),
              b: t.uuid({ id: 'fld_b' }).references({ kind: 'platform-user', onDelete: 'cascade' }),
            },
          }),
        },
      }),
    );
    const round = JSON.parse(JSON.stringify(ir)) as typeof ir;
    expect(round).toEqual(JSON.parse(JSON.stringify(ir)));
    expect(typeof round.tables[0]!.fields[0]!.default).toBe('object');
  });

  it('requires primaryKey in the DSL and rejects invalid PK fields', () => {
    expect(() =>
      table('t', {
        id: 'tbl_t',
        primaryKey: [],
        fields: { a: t.text({ id: 'fld_a' }) },
      }),
    ).toThrow(/primaryKey/);

    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.pk',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: {
              a: t.decimal({ id: 'fld_a', precision: 5, scale: 2 }),
            },
          }),
        },
      }),
    );
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'PRIMARY_KEY_INVALID_TYPE')).toBe(true);
  });

  it('classifies primary key changes as breaking', () => {
    const prev = canonicalizeSchema(
      defineSchema({
        id: 'app.pkc',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: {
              a: t.text({ id: 'fld_a' }),
              b: t.text({ id: 'fld_b' }),
            },
          }),
        },
      }),
    );
    const next = canonicalizeSchema(
      defineSchema({
        id: 'app.pkc',
        version: '2.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_b'],
            fields: {
              a: t.text({ id: 'fld_a' }),
              b: t.text({ id: 'fld_b' }),
            },
          }),
        },
      }),
    );
    const diff = diffSchemas(prev, next);
    expect(diff.changes.find((c) => c.code === 'CHANGE_PRIMARY_KEY')?.classification).toBe(
      'breaking',
    );
    expect(diff.suggestedBump).toBe('major');
  });
});
