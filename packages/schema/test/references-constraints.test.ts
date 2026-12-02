import { describe, expect, it } from 'vitest';
import {
  canonicalizeSchema,
  check,
  defineSchema,
  table,
  t,
  validateSchemaIR,
  type CheckConstraintIR,
} from '../src/index.js';
import { twoTableSchema } from './helpers.js';

describe('references', () => {
  it('validates same-db, cross-db, and platform-user refs', () => {
    const ir = canonicalizeSchema(twoTableSchema());
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(true);
    const person = ir.tables.find((x) => x.id === 'tbl_person')!;
    const orgRef = person.fields.find((f) => f.id === 'fld_person_org')!.references!;
    expect(orgRef.kind).toBe('same-db');
    const owner = person.fields.find((f) => f.id === 'fld_person_owner')!.references!;
    expect(owner.kind).toBe('platform-user');
    const remote = person.fields.find((f) => f.id === 'fld_person_remote')!.references!;
    expect(remote.kind).toBe('cross-db');
    if (remote.kind === 'cross-db') expect(remote.schemaId).toBe('crm.other');
  });

  it('errors on missing same-db target', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.m',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_x'],
            fields: {
              x: t.uuid({ id: 'fld_x' }).references({ kind: 'same-db', tableId: 'tbl_missing' }),
            },
          }),
        },
      }),
    );
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'MISSING_REF_TARGET')).toBe(true);
  });

  it('errors on set-null when field is non-nullable', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.sn',
        version: '1.0.0',
        tables: {
          a: table('a', {
            id: 'tbl_a',
            primaryKey: ['fld_a_id'],
            fields: { id: t.uuid({ id: 'fld_a_id' }) },
          }),
          b: table('b', {
            id: 'tbl_b',
            primaryKey: ['fld_b_a'],
            fields: {
              aId: t
                .uuid({ id: 'fld_b_a' })
                .references({ kind: 'same-db', tableId: 'tbl_a', onDelete: 'set-null' }),
            },
          }),
        },
      }),
    );
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'SET_NULL_NON_NULLABLE')).toBe(true);
  });

  it('flags cascade as risky warning without failing validation', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.c',
        version: '1.0.0',
        tables: {
          a: table('a', {
            id: 'tbl_a',
            primaryKey: ['fld_a_id'],
            fields: { id: t.uuid({ id: 'fld_a_id' }) },
          }),
          b: table('b', {
            id: 'tbl_b',
            primaryKey: ['fld_b_a'],
            fields: {
              aId: t
                .uuid({ id: 'fld_b_a' })
                .references({ kind: 'same-db', tableId: 'tbl_a', onDelete: 'cascade' }),
            },
          }),
        },
      }),
    );
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(true);
    const cascade = result.diagnostics.find((d) => d.code === 'RISKY_CASCADE');
    expect(cascade?.severity).toBe('warning');
    const ref = ir.tables
      .find((t) => t.id === 'tbl_b')!
      .fields.find((f) => f.id === 'fld_b_a')!.references!;
    expect(ref.cascadeRisky).toBe(true);
  });

  it('reports reference cycles as warnings', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.cycle',
        version: '1.0.0',
        tables: {
          a: table('a', {
            id: 'tbl_a',
            primaryKey: ['fld_a_id'],
            fields: {
              id: t.uuid({ id: 'fld_a_id' }),
              bId: t
                .uuid({ id: 'fld_a_b' })
                .nullable()
                .references({ kind: 'same-db', tableId: 'tbl_b' }),
            },
          }),
          b: table('b', {
            id: 'tbl_b',
            primaryKey: ['fld_b_id'],
            fields: {
              id: t.uuid({ id: 'fld_b_id' }),
              aId: t
                .uuid({ id: 'fld_b_a' })
                .nullable()
                .references({ kind: 'same-db', tableId: 'tbl_a' }),
            },
          }),
        },
      }),
    );
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(true);
    expect(result.diagnostics.some((d) => d.code === 'REFERENCE_CYCLE')).toBe(true);
  });
});

describe('check constraints', () => {
  it('accepts bounded declarative grammar', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.chk',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_name'],
            fields: {
              name: t.text({ id: 'fld_name' }),
              n: t.integer({ id: 'fld_n' }),
            },
            checks: [
              {
                id: 'chk_ok',
                constraint: check.and(
                  check.length('fld_name', { min: 1, max: 100 }),
                  check.or(check.gte('fld_n', 0), check.eq('fld_n', -1)),
                  check.not(check.inSet('fld_n', [999])),
                  check.notNull('fld_name'),
                ),
              },
            ],
          }),
        },
      }),
    );
    expect(validateSchemaIR(ir).ok).toBe(true);
  });

  it('errors on unknown field in constraint', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.chk2',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: { a: t.text({ id: 'fld_a' }) },
            checks: [{ id: 'chk_x', constraint: check.eq('fld_missing', 'x') }],
          }),
        },
      }),
    );
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'CONSTRAINT_UNKNOWN_FIELD')).toBe(true);
  });

  it('errors when constraint is too deep', () => {
    let node: CheckConstraintIR = check.eq('fld_a', 'x');
    for (let i = 0; i < 12; i++) node = check.not(node);

    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.deep',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: { a: t.text({ id: 'fld_a' }) },
            checks: [{ id: 'chk_deep', constraint: node }],
          }),
        },
      }),
    );
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'CONSTRAINT_TOO_DEEP')).toBe(true);
  });

  it('errors when constraint has too many nodes', () => {
    const children: CheckConstraintIR[] = [];
    for (let i = 0; i < 70; i++) children.push(check.eq('fld_a', i));
    // Nest in groups of 16 to satisfy per-group max while exceeding total nodes
    const groups: CheckConstraintIR[] = [];
    for (let i = 0; i < children.length; i += 8) {
      groups.push(check.and(...children.slice(i, i + 8)));
    }
    const node = check.or(...groups.slice(0, 16));

    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.wide',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: { a: t.integer({ id: 'fld_a' }) },
            checks: [{ id: 'chk_wide', constraint: node }],
          }),
        },
      }),
    );
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some(
        (d) => d.code === 'CONSTRAINT_TOO_LARGE' || d.code === 'CONSTRAINT_TOO_DEEP',
      ),
    ).toBe(true);
  });

  it('collects multiple diagnostics (not just first)', () => {
    const ir = canonicalizeSchema(
      defineSchema({
        id: 'app.multi',
        version: '1.0.0',
        tables: {
          t: table('t', {
            id: 'tbl_t',
            primaryKey: ['fld_a'],
            fields: {
              a: t.text({ id: 'fld_a' }).default('uuid'),
              b: t
                .uuid({ id: 'fld_b' })
                .references({ kind: 'same-db', tableId: 'tbl_nope', onDelete: 'set-null' }),
            },
            checks: [{ id: 'chk_bad', constraint: check.eq('fld_gone', 1) }],
          }),
        },
      }),
    );
    const result = validateSchemaIR(ir);
    expect(result.ok).toBe(false);
    const codes = new Set(result.diagnostics.map((d) => d.code));
    expect(codes.has('INVALID_DEFAULT')).toBe(true);
    expect(codes.has('MISSING_REF_TARGET')).toBe(true);
    expect(codes.has('SET_NULL_NON_NULLABLE')).toBe(true);
    expect(codes.has('CONSTRAINT_UNKNOWN_FIELD')).toBe(true);
  });
});
