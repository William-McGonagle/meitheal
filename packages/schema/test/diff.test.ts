import { describe, expect, it } from 'vitest';
import { canonicalizeSchema, defineSchema, diffSchemas, table, t } from '../src/index.js';

function schema(
  version: string,
  fields: Record<string, ReturnType<typeof t.text>>,
  tableName = 'customers',
  tableId = 'tbl_customer',
) {
  const primaryKey = [Object.values(fields)[0]!.id];
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version,
      tables: {
        [tableName]: table(tableName, {
          id: tableId,
          primaryKey,
          fields,
        }),
      },
    }),
  );
}

describe('diffSchemas', () => {
  it('detects stable-id rename as RENAME not drop+add', () => {
    const prev = schema('1.0.0', {
      name: t.text({ id: 'fld_name' }),
    });
    const next = schema(
      '1.0.1',
      { companyName: t.text({ id: 'fld_name' }) },
      'clients',
      'tbl_customer',
    );
    const diff = diffSchemas(prev, next);
    expect(diff.changes.some((c) => c.code === 'RENAME_FIELD')).toBe(true);
    expect(diff.changes.some((c) => c.code === 'RENAME_TABLE')).toBe(true);
    expect(diff.changes.some((c) => c.code === 'DROP_FIELD')).toBe(false);
    expect(diff.changes.some((c) => c.code === 'ADD_FIELD')).toBe(false);
    expect(diff.changes.some((c) => c.code === 'DROP_TABLE')).toBe(false);
    expect(diff.suggestedBump).toBe('patch');
  });

  it('classifies add nullable field and add table as safe / minor', () => {
    const prev = schema('1.0.0', { name: t.text({ id: 'fld_name' }) });
    const next = canonicalizeSchema(
      defineSchema({
        id: 'crm.customers',
        version: '1.1.0',
        tables: {
          customers: table('customers', {
            id: 'tbl_customer',
            primaryKey: ['fld_name'],
            fields: {
              name: t.text({ id: 'fld_name' }),
              note: t.text({ id: 'fld_note' }).nullable(),
            },
          }),
          tags: table('tags', {
            id: 'tbl_tag',
            primaryKey: ['fld_tag_id'],
            fields: { id: t.uuid({ id: 'fld_tag_id' }) },
          }),
        },
      }),
    );
    const diff = diffSchemas(prev, next);
    expect(diff.changes.find((c) => c.code === 'ADD_FIELD')?.classification).toBe('safe');
    expect(diff.changes.find((c) => c.code === 'ADD_TABLE')?.classification).toBe('safe');
    expect(diff.suggestedBump).toBe('minor');
  });

  it('classifies add required field without default as needs-mapping', () => {
    const prev = schema('1.0.0', { name: t.text({ id: 'fld_name' }) });
    const next = schema('1.1.0', {
      name: t.text({ id: 'fld_name' }),
      required: t.text({ id: 'fld_req' }),
    });
    const diff = diffSchemas(prev, next);
    expect(diff.changes.find((c) => c.code === 'ADD_FIELD_REQUIRED')?.classification).toBe(
      'needs-mapping',
    );
    expect(diff.suggestedBump).toBe('major');
  });

  it('classifies drop field/table as breaking / major', () => {
    const prev = canonicalizeSchema(
      defineSchema({
        id: 'crm.customers',
        version: '1.0.0',
        tables: {
          customers: table('customers', {
            id: 'tbl_customer',
            primaryKey: ['fld_name'],
            fields: {
              name: t.text({ id: 'fld_name' }),
              old: t.text({ id: 'fld_old' }),
            },
          }),
          gone: table('gone', {
            id: 'tbl_gone',
            primaryKey: ['fld_gone_id'],
            fields: { id: t.uuid({ id: 'fld_gone_id' }) },
          }),
        },
      }),
    );
    const next = schema('2.0.0', { name: t.text({ id: 'fld_name' }) });
    const diff = diffSchemas(prev, next);
    expect(diff.changes.find((c) => c.code === 'DROP_FIELD')?.classification).toBe('breaking');
    expect(diff.changes.find((c) => c.code === 'DROP_TABLE')?.classification).toBe('breaking');
    expect(diff.suggestedBump).toBe('major');
  });

  it('classifies enum widen as safe and enum removal as needs-mapping', () => {
    const prev = schema('1.0.0', {
      s: t.enum({ id: 'fld_s', values: ['a', 'b'] }),
    });
    const widened = schema('1.1.0', {
      s: t.enum({ id: 'fld_s', values: ['a', 'b', 'c'] }),
    });
    const removed = schema('2.0.0', {
      s: t.enum({ id: 'fld_s', values: ['a'] }),
    });
    expect(
      diffSchemas(prev, widened).changes.find((c) => c.code === 'ENUM_WIDEN')?.classification,
    ).toBe('safe');
    expect(
      diffSchemas(prev, removed).changes.find((c) => c.code === 'ENUM_CHANGE')?.classification,
    ).toBe('needs-mapping');
  });

  it('classifies nullability tighten and uniqueness add', () => {
    const prev = schema('1.0.0', {
      name: t.text({ id: 'fld_name' }).nullable(),
      email: t.text({ id: 'fld_email' }),
    });
    const next = schema('2.0.0', {
      name: t.text({ id: 'fld_name' }),
      email: t.text({ id: 'fld_email' }).unique(),
    });
    const diff = diffSchemas(prev, next);
    expect(diff.changes.find((c) => c.code === 'NULLABILITY_TIGHTEN')?.classification).toBe(
      'needs-mapping',
    );
    expect(diff.changes.find((c) => c.code === 'ADD_UNIQUENESS')?.classification).toBe('breaking');
  });

  it('classifies add default as safe and default change as needs-mapping', () => {
    const prev = schema('1.0.0', { n: t.integer({ id: 'fld_n' }) });
    const withDefault = schema('1.1.0', { n: t.integer({ id: 'fld_n' }).default(0) });
    const changed = schema('1.2.0', { n: t.integer({ id: 'fld_n' }).default(1) });
    expect(
      diffSchemas(prev, withDefault).changes.find((c) => c.code === 'ADD_DEFAULT')?.classification,
    ).toBe('safe');
    expect(
      diffSchemas(withDefault, changed).changes.find((c) => c.code === 'CHANGE_DEFAULT')
        ?.classification,
    ).toBe('needs-mapping');
  });

  it('classifies type changes: integer→bigint needs-mapping, text→integer breaking', () => {
    const prev = schema('1.0.0', {
      n: t.integer({ id: 'fld_n' }),
      t: t.text({ id: 'fld_t' }),
    });
    const next = schema('2.0.0', {
      n: t.bigint({ id: 'fld_n' }),
      t: t.integer({ id: 'fld_t' }),
    });
    const diff = diffSchemas(prev, next);
    expect(diff.changes.find((c) => c.code === 'TYPE_LOSSLESS')?.classification).toBe(
      'needs-mapping',
    );
    expect(diff.changes.find((c) => c.code === 'TYPE_CHANGE')?.classification).toBe('breaking');
  });

  it('classifies add non-unique index as safe and unique index as breaking', () => {
    const prev = canonicalizeSchema(
      defineSchema({
        id: 'crm.customers',
        version: '1.0.0',
        tables: {
          customers: table('customers', {
            id: 'tbl_customer',
            primaryKey: ['fld_name'],
            fields: { name: t.text({ id: 'fld_name' }) },
          }),
        },
      }),
    );
    const withIdx = canonicalizeSchema(
      defineSchema({
        id: 'crm.customers',
        version: '1.1.0',
        tables: {
          customers: table('customers', {
            id: 'tbl_customer',
            primaryKey: ['fld_name'],
            fields: { name: t.text({ id: 'fld_name' }) },
            indexes: [{ id: 'idx_name', fields: ['fld_name'] }],
          }),
        },
      }),
    );
    const withUnique = canonicalizeSchema(
      defineSchema({
        id: 'crm.customers',
        version: '2.0.0',
        tables: {
          customers: table('customers', {
            id: 'tbl_customer',
            primaryKey: ['fld_name'],
            fields: { name: t.text({ id: 'fld_name' }) },
            indexes: [{ id: 'idx_name', fields: ['fld_name'], unique: true }],
          }),
        },
      }),
    );
    expect(
      diffSchemas(prev, withIdx).changes.find((c) => c.code === 'ADD_INDEX')?.classification,
    ).toBe('safe');
    expect(
      diffSchemas(withIdx, withUnique).changes.find((c) => c.code === 'INDEX_ADD_UNIQUE')
        ?.classification,
    ).toBe('breaking');
  });

  it('orders changes deterministically', () => {
    const prev = canonicalizeSchema(
      defineSchema({
        id: 'crm.customers',
        version: '1.0.0',
        tables: {
          z: table('z', {
            id: 'tbl_z',
            primaryKey: ['fld_a'],
            fields: { a: t.text({ id: 'fld_a' }) },
          }),
          a: table('a', {
            id: 'tbl_a',
            primaryKey: ['fld_b'],
            fields: { b: t.text({ id: 'fld_b' }) },
          }),
        },
      }),
    );
    const next = canonicalizeSchema(
      defineSchema({
        id: 'crm.customers',
        version: '2.0.0',
        tables: {
          z: table('z', {
            id: 'tbl_z',
            primaryKey: ['fld_a'],
            fields: { a: t.text({ id: 'fld_a' }) },
          }),
        },
      }),
    );
    const diff = diffSchemas(prev, next);
    const paths = diff.changes.map((c) => c.path);
    expect(paths).toEqual([...paths].sort());
  });

  it('includes human-readable preview strings', () => {
    const prev = schema('1.0.0', { name: t.text({ id: 'fld_name' }) });
    const next = schema('1.0.1', { companyName: t.text({ id: 'fld_name' }) });
    const diff = diffSchemas(prev, next);
    const rename = diff.changes.find((c) => c.code === 'RENAME_FIELD')!;
    expect(rename.preview).toMatch(/rename field/);
    expect(rename.preview).toContain('fld_name');
  });

  it('returns none bump when identical', () => {
    const ir = schema('1.0.0', { name: t.text({ id: 'fld_name' }) });
    expect(diffSchemas(ir, ir).suggestedBump).toBe('none');
    expect(diffSchemas(ir, ir).changes).toEqual([]);
  });
});
