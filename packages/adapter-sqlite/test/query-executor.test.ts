import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeQuery } from '../src/index.js';
import {
  F_ACTIVE,
  F_AMOUNT,
  F_BIG,
  F_ID,
  F_META,
  F_NAME,
  F_OWNER,
  F_QTY,
  F_RANK,
  TABLE,
  createHarness,
  destroyHarness,
  q,
  tid,
  type Harness,
} from './query-test-helpers.js';

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await destroyHarness(h);
});

async function seed(rows: Array<Record<string, unknown>>) {
  for (const r of rows) {
    await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({
        op: 'create',
        table: TABLE,
        data: {
          [F_ID]: tid(String(r['id'])),
          [F_NAME]:
            r['name'] === null || r['name'] === undefined
              ? { type: 'null' }
              : { type: 'text', value: String(r['name']) },
          [F_AMOUNT]:
            r['amount'] === null || r['amount'] === undefined
              ? { type: 'null' }
              : { type: 'decimal', value: String(r['amount']) },
          [F_QTY]:
            r['qty'] === null || r['qty'] === undefined
              ? { type: 'null' }
              : { type: 'integer', value: Number(r['qty']) },
          [F_BIG]:
            r['big'] === null || r['big'] === undefined
              ? { type: 'null' }
              : { type: 'bigint', value: String(r['big']) },
          [F_ACTIVE]: { type: 'boolean', value: Boolean(r['active'] ?? true) },
          [F_META]:
            r['meta'] === null || r['meta'] === undefined
              ? { type: 'null' }
              : { type: 'json', value: r['meta'] },
          [F_OWNER]: tid(String(r['owner'] ?? 'u1')),
          [F_RANK]:
            r['rank'] === null || r['rank'] === undefined
              ? { type: 'null' }
              : { type: 'integer', value: Number(r['rank']) },
        },
      }),
    );
  }
}

describe('executeQuery — CRUD', () => {
  it('creates, finds, updates with revision, and deletes', async () => {
    const created = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({
        op: 'create',
        table: TABLE,
        data: {
          [F_ID]: tid('c1'),
          [F_NAME]: tid('Ada'),
          [F_AMOUNT]: { type: 'decimal', value: '10.50' },
          [F_QTY]: { type: 'integer', value: 2 },
          [F_BIG]: { type: 'bigint', value: String(2n ** 60n) },
          [F_ACTIVE]: { type: 'boolean', value: true },
          [F_META]: { type: 'json', value: { tags: ['a'] } },
          [F_OWNER]: tid('alice'),
          [F_RANK]: { type: 'integer', value: 1 },
        },
      }),
    );
    expect(created.kind).toBe('write');
    if (created.kind !== 'write') return;
    expect(created.revision).toBe(1);
    expect(created.row?.[F_BIG]).toBe(String(2n ** 60n));
    expect(created.row?.[F_AMOUNT]).toBe('10.5');
    expect(created.row?.[F_META]).toEqual({ tags: ['a'] });
    expect(created.row?.[F_ACTIVE]).toBe(true);

    const found = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({ op: 'findById', table: TABLE, id: tid('c1') }),
    );
    expect(found.kind).toBe('row');
    if (found.kind === 'row') expect(found.row?.[F_NAME]).toBe('Ada');

    await expect(
      executeQuery(
        h.manager,
        'app',
        h.physical,
        q({
          op: 'update',
          table: TABLE,
          id: tid('c1'),
          data: { [F_NAME]: tid('Bob') },
          expectedRevision: '99',
        }),
      ),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { expected: 99, actual: 1 },
    });

    const updated = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({
        op: 'update',
        table: TABLE,
        id: tid('c1'),
        data: { [F_NAME]: tid('Bob') },
        expectedRevision: '1',
      }),
    );
    expect(updated.kind).toBe('write');
    if (updated.kind === 'write') {
      expect(updated.revision).toBe(2);
      expect(updated.row?.[F_NAME]).toBe('Bob');
    }

    await expect(
      executeQuery(
        h.manager,
        'app',
        h.physical,
        q({
          op: 'create',
          table: TABLE,
          data: {
            [F_ID]: tid('c1'),
            [F_OWNER]: tid('x'),
            [F_ACTIVE]: { type: 'boolean', value: true },
          },
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({
        op: 'delete',
        table: TABLE,
        id: tid('c1'),
        expectedRevision: '2',
      }),
    );

    const missing = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({ op: 'findById', table: TABLE, id: tid('c1') }),
    );
    expect(missing.kind).toBe('row');
    if (missing.kind === 'row') expect(missing.row).toBeNull();
  });
});

describe('executeQuery — pagination across NULLs', () => {
  it('pages deterministically with multi-column order and NULL ties', async () => {
    await seed([
      { id: '1', name: null, rank: 1, owner: 'u' },
      { id: '2', name: null, rank: 2, owner: 'u' },
      { id: '3', name: 'a', rank: 1, owner: 'u' },
      { id: '4', name: 'a', rank: 2, owner: 'u' },
      { id: '5', name: 'b', rank: null, owner: 'u' },
      { id: '6', name: 'b', rank: 1, owner: 'u' },
    ]);

    const page1 = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({
        op: 'findMany',
        table: TABLE,
        orderBy: [
          { field: F_NAME, direction: 'asc' },
          { field: F_RANK, direction: 'asc' },
        ],
        limit: 2,
        select: [F_ID, F_NAME, F_RANK],
      }),
    );
    expect(page1.kind).toBe('rows');
    if (page1.kind !== 'rows') return;
    expect(page1.rows.map((r) => r[F_ID])).toEqual(['1', '2']);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({
        op: 'findMany',
        table: TABLE,
        orderBy: [
          { field: F_NAME, direction: 'asc' },
          { field: F_RANK, direction: 'asc' },
        ],
        limit: 2,
        cursor: page1.nextCursor,
        select: [F_ID, F_NAME, F_RANK],
      }),
    );
    expect(page2.kind).toBe('rows');
    if (page2.kind !== 'rows') return;
    expect(page2.rows.map((r) => r[F_ID])).toEqual(['3', '4']);

    const page3 = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({
        op: 'findMany',
        table: TABLE,
        orderBy: [
          { field: F_NAME, direction: 'asc' },
          { field: F_RANK, direction: 'asc' },
        ],
        limit: 2,
        cursor: page2.nextCursor,
        select: [F_ID, F_NAME, F_RANK],
      }),
    );
    expect(page3.kind).toBe('rows');
    if (page3.kind !== 'rows') return;
    expect(page3.rows.map((r) => r[F_ID])).toEqual(['5', '6']);
    expect(page3.nextCursor).toBeUndefined();
  });
});

describe('executeQuery — decimal / bigint / json', () => {
  it('sums and compares decimals exactly; round-trips bigint and json', async () => {
    await seed([
      { id: 'd1', amount: '0.1', owner: 'u', active: true },
      { id: 'd2', amount: '0.2', owner: 'u', active: true },
      { id: 'd3', amount: '10', owner: 'u', active: true },
    ]);

    const gt = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({
        op: 'findMany',
        table: TABLE,
        filter: {
          op: 'gt',
          field: F_AMOUNT,
          value: { type: 'decimal', value: '1' },
        },
        select: [F_ID],
      }),
    );
    expect(gt.kind).toBe('rows');
    if (gt.kind === 'rows') expect(gt.rows.map((r) => r[F_ID])).toEqual(['d3']);

    const agg = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({
        op: 'aggregate',
        table: TABLE,
        aggregates: [
          { fn: 'sum', alias: 'total', field: F_AMOUNT },
          { fn: 'min', alias: 'lo', field: F_AMOUNT },
          { fn: 'max', alias: 'hi', field: F_AMOUNT },
        ],
      }),
    );
    expect(agg.kind).toBe('aggregates');
    if (agg.kind === 'aggregates') {
      expect(agg.aggregates['total']).toBe('10.3');
      expect(agg.aggregates['lo']).toBe('0.1');
      expect(agg.aggregates['hi']).toBe('10');
    }

    await seed([
      {
        id: 'j1',
        meta: { nested: { n: 1 }, z: true },
        big: String(2n ** 62n),
        owner: 'u',
        active: true,
      },
    ]);
    const row = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({ op: 'findById', table: TABLE, id: tid('j1') }),
    );
    expect(row.kind).toBe('row');
    if (row.kind === 'row') {
      expect(row.row?.[F_META]).toEqual({ nested: { n: 1 }, z: true });
      expect(row.row?.[F_BIG]).toBe(String(2n ** 62n));
    }
  });
});

describe('executeQuery — batch / outbox / idempotency', () => {
  it('rolls back batch atomically', async () => {
    await seed([{ id: 'b1', owner: 'u', active: true }]);
    await expect(
      executeQuery(
        h.manager,
        'app',
        h.physical,
        q({
          op: 'batch',
          items: [
            {
              op: 'create',
              table: TABLE,
              data: {
                [F_ID]: tid('b2'),
                [F_OWNER]: tid('u'),
                [F_ACTIVE]: { type: 'boolean', value: true },
              },
            },
            {
              op: 'create',
              table: TABLE,
              data: {
                [F_ID]: tid('b1'),
                [F_OWNER]: tid('u'),
                [F_ACTIVE]: { type: 'boolean', value: true },
              },
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const count = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({ op: 'count', table: TABLE }),
    );
    expect(count.kind).toBe('count');
    if (count.kind === 'count') expect(count.count).toBe(1);
  });

  it('writes outbox in the same transaction (rollback removes it)', async () => {
    await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({
        op: 'create',
        table: TABLE,
        data: {
          [F_ID]: tid('o1'),
          [F_OWNER]: tid('u'),
          [F_ACTIVE]: { type: 'boolean', value: true },
        },
      }),
      { outbox: { eventType: 'item.created', payload: { id: 'o1' } } },
    );

    const pending = await h.manager.claimOutbox('app', 10);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.eventType).toBe('item.created');

    await expect(
      h.manager.transaction('app', (tx) => {
        tx.enqueueOutbox('will.rollback', { x: 1 });
        throw new Error('boom');
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
    const after = await h.manager.claimOutbox('app', 10);
    // Prior committed outbox remains; rolled-back enqueue is gone.
    expect(after).toHaveLength(1);
    expect(after[0]!.eventType).toBe('item.created');
  });

  it('honors outbox attached on the query AST (ctx.db / wire path)', async () => {
    await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({
        op: 'create',
        table: TABLE,
        data: {
          [F_ID]: tid('o2'),
          [F_OWNER]: tid('u'),
          [F_ACTIVE]: { type: 'boolean', value: true },
        },
        outbox: { eventType: 'item.created.ast', payload: { id: 'o2' } },
      }),
    );

    const pending = await h.manager.claimOutbox('app', 10);
    expect(pending.some((e) => e.eventType === 'item.created.ast')).toBe(true);
  });

  it('replays idempotent create; conflicts on digest mismatch', async () => {
    const key = 'idem-1';
    const q1 = q({
      op: 'create',
      table: TABLE,
      data: {
        [F_ID]: tid('i1'),
        [F_OWNER]: tid('u'),
        [F_ACTIVE]: { type: 'boolean', value: true },
        [F_NAME]: tid('one'),
      },
      idempotencyKey: key,
    });
    const first = await executeQuery(h.manager, 'app', h.physical, q1);
    const second = await executeQuery(h.manager, 'app', h.physical, q1);
    expect(second).toEqual(first);

    const count = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({ op: 'count', table: TABLE }),
    );
    if (count.kind === 'count') expect(count.count).toBe(1);

    await expect(
      executeQuery(
        h.manager,
        'app',
        h.physical,
        q({
          op: 'create',
          table: TABLE,
          data: {
            [F_ID]: tid('i1'),
            [F_OWNER]: tid('u'),
            [F_ACTIVE]: { type: 'boolean', value: true },
            [F_NAME]: tid('other'),
          },
          idempotencyKey: key,
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('executeQuery — row filter and field denial', () => {
  it('enforces rowFilter on reads/writes and create visibility', async () => {
    await seed([
      { id: 'r1', owner: 'alice', active: true, name: 'A' },
      { id: 'r2', owner: 'bob', active: true, name: 'B' },
    ]);

    const ctx = {
      rowFilter: { op: 'eq' as const, field: F_OWNER, value: { ref: 'actor.userId' as const } },
      predicateContext: { userId: 'alice' },
    };

    const many = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({ op: 'findMany', table: TABLE, select: [F_ID] }),
      ctx,
    );
    expect(many.kind).toBe('rows');
    if (many.kind === 'rows') expect(many.rows.map((r) => r[F_ID])).toEqual(['r1']);

    await expect(
      executeQuery(
        h.manager,
        'app',
        h.physical,
        q({
          op: 'create',
          table: TABLE,
          data: {
            [F_ID]: tid('r3'),
            [F_OWNER]: tid('bob'),
            [F_ACTIVE]: { type: 'boolean', value: true },
          },
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    await expect(
      executeQuery(
        h.manager,
        'app',
        h.physical,
        q({
          op: 'update',
          table: TABLE,
          id: tid('r2'),
          data: { [F_NAME]: tid('X') },
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('denies filters on disallowed fields', async () => {
    await expect(
      executeQuery(
        h.manager,
        'app',
        h.physical,
        q({
          op: 'findMany',
          table: TABLE,
          filter: { op: 'eq', field: F_OWNER, value: tid('x') },
        }),
        { allowedFields: [F_ID, F_NAME] },
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});

describe('executeQuery — LIKE escaping', () => {
  it('matches literal % and _ only when escaped by compiler', async () => {
    await seed([
      { id: 'l1', name: '100%', owner: 'u', active: true },
      { id: 'l2', name: '100_x', owner: 'u', active: true },
      { id: 'l3', name: '100x', owner: 'u', active: true },
    ]);
    const pct = await executeQuery(
      h.manager,
      'app',
      h.physical,
      q({
        op: 'findMany',
        table: TABLE,
        filter: {
          op: 'contains',
          field: F_NAME,
          value: { type: 'text', value: '%' },
        },
        select: [F_ID],
      }),
    );
    expect(pct.kind).toBe('rows');
    if (pct.kind === 'rows') expect(pct.rows.map((r) => r[F_ID])).toEqual(['l1']);
  });
});

describe('executeQuery — NOT_FOUND delete', () => {
  it('throws NOT_FOUND for missing rows', async () => {
    await expect(
      executeQuery(
        h.manager,
        'app',
        h.physical,
        q({ op: 'delete', table: TABLE, id: tid('nope') }),
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
