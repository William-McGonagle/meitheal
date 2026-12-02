import { describe, expect, it } from 'vitest';
import {
  MAX_FIELDS_PER_TABLE,
  MAX_TABLES,
  SchemaAuthoringError,
  canonicalizeSchema,
  check,
  createRecordValidators,
  defineSchema,
  findTableById,
  schemaIrSchema,
  table,
  t,
  validateSchemaIR,
} from '../src/index.js';
import { irFrom } from './helpers.js';

describe('limits and misc', () => {
  it('rejects too many fields at canonicalize', () => {
    const fields: Record<string, ReturnType<typeof t.text>> = {};
    for (let i = 0; i < MAX_FIELDS_PER_TABLE + 1; i++) {
      const name = `f${i}`;
      fields[name] = t.text({ id: `fld_f${String(i).padStart(3, '0')}` });
    }
    expect(() =>
      canonicalizeSchema(
        defineSchema({
          id: 'app.lim',
          version: '1.0.0',
          tables: {
            t: table('t', {
              id: 'tbl_t',
              primaryKey: ['fld_f000'],
              fields,
            }),
          },
        }),
      ),
    ).toThrow(SchemaAuthoringError);
  });

  it('rejects too many tables at defineSchema', () => {
    const tables: Record<string, ReturnType<typeof table>> = {};
    for (let i = 0; i < MAX_TABLES + 1; i++) {
      const name = `t${i}`;
      const fieldId = `fld_a${String(i).padStart(2, '0')}`;
      tables[name] = table(name, {
        id: `tbl_t${String(i).padStart(2, '0')}`,
        primaryKey: [fieldId],
        fields: { a: t.text({ id: fieldId }) },
      });
    }
    expect(() => defineSchema({ id: 'app.many', version: '1.0.0', tables })).toThrow(/64/);
  });

  it('rejects decimal scale > precision at authoring', () => {
    expect(() => t.decimal({ id: 'fld_x', precision: 5, scale: 6 })).toThrow(/scale/);
  });

  it('rejects empty enum', () => {
    expect(() => t.enum({ id: 'fld_e', values: [] })).toThrow();
  });

  it('rejects duplicate enum values', () => {
    expect(() => t.enum({ id: 'fld_e', values: ['a', 'a'] })).toThrow(/duplicate/);
  });

  it('schemaIrSchema parses canonical IR', () => {
    const ir = irFrom();
    const parsed = schemaIrSchema.parse(ir);
    expect(parsed.id).toBe('crm.customers');
  });

  it('schemaIrSchema rejects unknown keys (strict)', () => {
    const ir = irFrom();
    expect(() => schemaIrSchema.parse({ ...ir, extra: true })).toThrow();
  });

  it('findTableById works', () => {
    const ir = irFrom();
    expect(findTableById(ir, 'tbl_customer')?.name).toBe('customers');
    expect(findTableById(ir, 'tbl_nope')).toBeUndefined();
  });

  it('index referencing unknown field fails at canonicalize', () => {
    expect(() =>
      canonicalizeSchema(
        defineSchema({
          id: 'app.idx',
          version: '1.0.0',
          tables: {
            t: table('t', {
              id: 'tbl_t',
              primaryKey: ['fld_a'],
              fields: { a: t.text({ id: 'fld_a' }) },
              indexes: [{ id: 'idx_x', fields: ['fld_missing'] }],
            }),
          },
        }),
      ),
    ).toThrow(/unknown field/);
  });

  it('duplicate field ids fail at canonicalize', () => {
    expect(() =>
      canonicalizeSchema(
        defineSchema({
          id: 'app.dup',
          version: '1.0.0',
          tables: {
            t: table('t', {
              id: 'tbl_t',
              primaryKey: ['fld_same'],
              fields: {
                a: t.text({ id: 'fld_same' }),
                b: t.text({ id: 'fld_same' }),
              },
            }),
          },
        }),
      ),
    ).toThrow(/duplicate field id/);
  });

  it('duplicate table ids fail at canonicalize', () => {
    expect(() =>
      canonicalizeSchema(
        defineSchema({
          id: 'app.dup2',
          version: '1.0.0',
          tables: {
            a: table('a', {
              id: 'tbl_same',
              primaryKey: ['fld_x'],
              fields: { x: t.text({ id: 'fld_x' }) },
            }),
            b: table('b', {
              id: 'tbl_same',
              primaryKey: ['fld_y'],
              fields: { y: t.text({ id: 'fld_y' }) },
            }),
          },
        }),
      ),
    ).toThrow(/duplicate table id/);
  });

  it('check helper length with only min works', () => {
    const c = check.length('fld_a', { min: 1 });
    expect(c).toEqual({ kind: 'length', fieldId: 'fld_a', min: 1 });
  });

  it('validateSchemaIR reports invalid version on mutated-shape objects', () => {
    const ir = { ...irFrom(), version: 'not-a-version' };
    // unfreeze copy
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === 'INVALID_VERSION' || d.code === 'IR_SHAPE_INVALID'),
    ).toBe(true);
  });

  it('cross-db refs do not require local table presence', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.xd',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_r'],
            fields: {
              r: t.uuid({ id: 'fld_r' }).references({
                kind: 'cross-db',
                schemaId: 'other.schema',
                tableId: 'tbl_elsewhere',
              }),
            },
          }),
        },
      }),
    );
    expect(validateSchemaIR(ir).ok).toBe(true);
  });

  it('boolean and json create validators accept edge values', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.bj',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_id'],
            fields: {
              id: t.uuid({ id: 'fld_id' }),
              b: t.boolean({ id: 'fld_b' }),
              j: t.json({ id: 'fld_j' }),
            },
          }),
        },
      }),
    );
    const v = createRecordValidators(ir).tables['t']!;
    const id = '00000000-0000-4000-8000-000000000001';
    expect(v.create.parse({ id, b: false, j: { a: 1 } })).toEqual({ id, b: false, j: { a: 1 } });
    expect(v.create.parse({ id, b: true, j: [1, 'x', null] })).toBeTruthy();
  });
});
