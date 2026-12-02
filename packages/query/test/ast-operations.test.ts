import { describe, expect, it } from 'vitest';
import { MAX_BATCH_SIZE, f, lit, q, querySchema, validateQuery } from '../src/index.js';
import { customerSchemaView } from './helpers.js';

const view = customerSchemaView();
const id = lit.uuid('11111111-1111-4111-8111-111111111111');

describe('querySchema operations', () => {
  it('accepts findById', () => {
    const query = q.findById('tbl_customers', id, { select: ['fld_name'] });
    expect(querySchema.safeParse(query).success).toBe(true);
    expect(validateQuery(query, { schemaView: view }).ok).toBe(true);
  });

  it('accepts findMany with filter, order, select, limit', () => {
    const query = q.findMany('tbl_customers', {
      filter: f.eq('fld_active', lit.boolean(true)),
      orderBy: [{ field: 'fld_name' as never, direction: 'asc' }],
      select: ['fld_id', 'fld_name'],
      limit: 25,
    });
    expect(querySchema.safeParse(query).success).toBe(true);
    expect(validateQuery(query, { schemaView: view }).ok).toBe(true);
  });

  it('accepts create with data map', () => {
    const query = q.create(
      'tbl_customers',
      {
        fld_id: id,
        fld_name: lit.text('Ada'),
        fld_balance: lit.decimal('10.5'),
        fld_active: lit.boolean(true),
        fld_created: lit.timestamp('2024-01-01T00:00:00.000Z'),
        fld_bigint: lit.bigint('1'),
      },
      { idempotencyKey: 'create-1' },
    );
    expect(querySchema.safeParse(query).success).toBe(true);
    expect(validateQuery(query, { schemaView: view }).ok).toBe(true);
  });

  it('accepts update with expectedRevision', () => {
    const query = q.update(
      'tbl_customers',
      id,
      { fld_name: lit.text('Grace') },
      { expectedRevision: '3', idempotencyKey: 'upd-1' },
    );
    expect(querySchema.safeParse(query).success).toBe(true);
    expect(validateQuery(query, { schemaView: view }).ok).toBe(true);
  });

  it('accepts create with transactional outbox attachment', () => {
    const query = q.create(
      'tbl_customers',
      {
        fld_id: id,
        fld_name: lit.text('Ada'),
        fld_balance: lit.decimal('10.5'),
        fld_active: lit.boolean(true),
        fld_created: lit.timestamp('2024-01-01T00:00:00.000Z'),
        fld_bigint: lit.bigint('1'),
      },
      {
        outbox: {
          eventType: 'customer.created',
          payload: { id: '11111111-1111-4111-8111-111111111111' },
        },
      },
    );
    expect(querySchema.safeParse(query).success).toBe(true);
    expect(query.outbox?.eventType).toBe('customer.created');
  });

  it('accepts delete with expectedRevision', () => {
    const query = q.delete('tbl_customers', id, { expectedRevision: '1' });
    expect(querySchema.safeParse(query).success).toBe(true);
    expect(validateQuery(query, { schemaView: view }).ok).toBe(true);
  });

  it('accepts count with filter', () => {
    const query = q.count('tbl_customers', {
      filter: f.isNotNull('fld_notes'),
    });
    expect(querySchema.safeParse(query).success).toBe(true);
    expect(validateQuery(query, { schemaView: view }).ok).toBe(true);
  });

  it('accepts aggregate count/sum/min/max/avg', () => {
    const query = q.aggregate('tbl_customers', [
      { fn: 'count', alias: 'n' as never },
      { fn: 'sum', alias: 'total' as never, field: 'fld_balance' as never },
      { fn: 'min', alias: 'lo' as never, field: 'fld_age' as never },
      { fn: 'max', alias: 'hi' as never, field: 'fld_age' as never },
      { fn: 'avg', alias: 'mean' as never, field: 'fld_balance' as never },
    ]);
    expect(querySchema.safeParse(query).success).toBe(true);
    expect(validateQuery(query, { schemaView: view }).ok).toBe(true);
  });

  it('accepts batch of create/update/delete', () => {
    const query = q.batch([
      q.create('tbl_customers', { fld_name: lit.text('A') }, { idempotencyKey: 'b1' }),
      q.update('tbl_customers', id, { fld_name: lit.text('B') }, { idempotencyKey: 'b2' }),
      q.delete('tbl_customers', id, { idempotencyKey: 'b3' }),
    ]);
    expect(querySchema.safeParse(query).success).toBe(true);
  });

  it('rejects empty batch', () => {
    expect(querySchema.safeParse({ op: 'batch', items: [] }).success).toBe(false);
  });

  it('rejects batch over MAX_BATCH_SIZE', () => {
    const items = Array.from({ length: MAX_BATCH_SIZE + 1 }, (_, i) =>
      q.create('tbl_customers', { fld_name: lit.text(`n${i}`) }, { idempotencyKey: `k${i}` }),
    );
    expect(querySchema.safeParse(q.batch(items)).success).toBe(false);
  });

  it('accepts batch at exactly MAX_BATCH_SIZE', () => {
    const items = Array.from({ length: MAX_BATCH_SIZE }, (_, i) =>
      q.create('tbl_customers', { fld_name: lit.text(`n${i}`) }, { idempotencyKey: `k${i}` }),
    );
    expect(querySchema.safeParse(q.batch(items)).success).toBe(true);
  });

  it('rejects duplicate idempotency keys in batch', () => {
    const query = q.batch([
      q.create('tbl_customers', { fld_name: lit.text('A') }, { idempotencyKey: 'same' }),
      q.create('tbl_customers', { fld_name: lit.text('B') }, { idempotencyKey: 'same' }),
    ]);
    expect(querySchema.safeParse(query).success).toBe(false);
  });

  it('rejects unknown op', () => {
    expect(querySchema.safeParse({ op: 'rawSql', sql: 'SELECT 1' }).success).toBe(false);
  });

  it('rejects create with empty data', () => {
    expect(querySchema.safeParse({ op: 'create', table: 'tbl_customers', data: {} }).success).toBe(
      false,
    );
  });

  it('rejects invalid table id grammar', () => {
    expect(() => q.findMany('bad table!')).toThrow();
    expect(querySchema.safeParse({ op: 'findMany', table: 'bad table!' }).success).toBe(false);
  });

  it('rejects findMany offset-style fields (strict)', () => {
    expect(
      querySchema.safeParse({
        op: 'findMany',
        table: 'tbl_customers',
        offset: 10,
      }).success,
    ).toBe(false);
  });

  it('select undefined means all authorized fields later (structural ok)', () => {
    const query = q.findMany('tbl_customers');
    expect(query.select).toBeUndefined();
    expect(querySchema.safeParse(query).success).toBe(true);
  });
});

describe('filter operators', () => {
  const ops = [
    f.eq('fld_name', lit.text('x')),
    f.ne('fld_name', lit.text('x')),
    f.lt('fld_age', lit.integer(10)),
    f.lte('fld_age', lit.integer(10)),
    f.gt('fld_age', lit.integer(10)),
    f.gte('fld_age', lit.integer(10)),
    f.in('fld_name', [lit.text('a'), lit.text('b')]),
    f.isNull('fld_notes'),
    f.isNotNull('fld_notes'),
    f.startsWith('fld_name', 'Ad'),
    f.contains('fld_name', 'da', { caseSensitive: false }),
    f.and(f.eq('fld_active', lit.boolean(true)), f.isNotNull('fld_notes')),
    f.or(f.eq('fld_name', lit.text('a')), f.eq('fld_name', lit.text('b'))),
    f.not(f.eq('fld_active', lit.boolean(false))),
  ];

  for (const filter of ops) {
    it(`accepts filter op ${filter.op}`, () => {
      const query = q.findMany('tbl_customers', { filter });
      expect(querySchema.safeParse(query).success).toBe(true);
      expect(validateQuery(query, { schemaView: view }).ok).toBe(true);
    });
  }
});
