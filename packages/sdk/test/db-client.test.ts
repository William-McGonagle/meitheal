import { describe, expect, it } from 'vitest';
import {
  PlatformError,
  createDbClient,
  decodeDbRow,
  encodeDbValue,
  type DbFieldMeta,
  type DbTableMeta,
  type DbTableClient,
  type FunctionDbHandle,
} from '../src/index.js';

const items: DbTableMeta = {
  tableId: 'tbl_item',
  primaryKey: ['id'],
  fields: {
    id: { id: 'fld_id', kind: 'uuid', nullable: false },
    title: { id: 'fld_title', kind: 'text', nullable: false },
    qty: { id: 'fld_qty', kind: 'integer', nullable: false },
    big: { id: 'fld_big', kind: 'bigint', nullable: true },
    price: { id: 'fld_price', kind: 'decimal', nullable: true },
    done: { id: 'fld_done', kind: 'boolean', nullable: false },
    at: { id: 'fld_at', kind: 'timestamp', nullable: true },
    meta: { id: 'fld_meta', kind: 'json', nullable: true },
    status: { id: 'fld_status', kind: 'enum', nullable: false },
  },
};

interface Item {
  id: string;
  title: string;
  qty: number;
  big: string | null;
  price: string | null;
  done: boolean;
  at: string | null;
  meta: unknown;
  status: 'open' | 'closed';
}

type ItemClient = DbTableClient<
  Item,
  Partial<Item>,
  Partial<Item>,
  Partial<Item>,
  string,
  keyof Item & string
>;

function recorder(responses: unknown[]) {
  const calls: unknown[] = [];
  const handle: FunctionDbHandle = {
    async execute(query) {
      calls.push(query);
      return responses.shift();
    },
    table() {
      throw new Error('typed client must go through execute()');
    },
  };
  return { calls, handle };
}

const ID = '3f2b8c1e-5d4a-4b6c-8e7f-0a1b2c3d4e5f';

function client(responses: unknown[]) {
  const r = recorder(responses);
  const db = createDbClient<{ items: ItemClient }>(r.handle, { items });
  return { db, calls: r.calls };
}

describe('encodeDbValue', () => {
  const f = (kind: DbFieldMeta['kind'], nullable = false): DbFieldMeta => ({
    id: 'fld_x',
    kind,
    nullable,
  });

  it('tags each wire kind and keeps bigint/decimal exact', () => {
    expect(encodeDbValue(f('text'), 'a')).toEqual({ type: 'text', value: 'a' });
    expect(encodeDbValue(f('enum'), 'open')).toEqual({ type: 'text', value: 'open' });
    expect(encodeDbValue(f('date'), '2026-01-02')).toEqual({ type: 'text', value: '2026-01-02' });
    expect(encodeDbValue(f('uuid'), ID)).toEqual({ type: 'uuid', value: ID });
    expect(encodeDbValue(f('integer'), 7)).toEqual({ type: 'integer', value: 7 });
    expect(encodeDbValue(f('bigint'), '9007199254740993')).toEqual({
      type: 'bigint',
      value: '9007199254740993',
    });
    expect(encodeDbValue(f('bigint'), 9007199254740993n)).toEqual({
      type: 'bigint',
      value: '9007199254740993',
    });
    expect(encodeDbValue(f('decimal'), '-12.340')).toEqual({ type: 'decimal', value: '-12.340' });
    expect(encodeDbValue(f('boolean'), false)).toEqual({ type: 'boolean', value: false });
    expect(encodeDbValue(f('timestamp'), '2026-01-02T03:04:05.000Z')).toEqual({
      type: 'timestamp',
      value: '2026-01-02T03:04:05.000Z',
    });
    expect(encodeDbValue(f('json'), { a: [1, null] })).toEqual({
      type: 'json',
      value: { a: [1, null] },
    });
  });

  it('encodes null only for nullable fields', () => {
    expect(encodeDbValue(f('text', true), null)).toEqual({ type: 'null' });
    expect(() => encodeDbValue(f('text'), null, 'title')).toThrow(/not nullable/);
  });

  it('refuses mismatched values (floats for decimals, unsafe integers, wrong types)', () => {
    for (const [kind, value] of [
      ['decimal', 1.5],
      ['decimal', '1e3'],
      ['integer', 1.5],
      ['integer', 2 ** 53],
      ['integer', '1'],
      ['bigint', 1.5],
      ['bigint', '1.5'],
      ['text', 1],
      ['boolean', 'true'],
      ['uuid', 5],
      ['timestamp', new Date()],
      ['json', undefined],
    ] as const) {
      expect(() => encodeDbValue(f(kind), value), `${kind} ${String(value)}`).toThrow(
        PlatformError,
      );
    }
  });

  it('keeps hostile strings as plain data', () => {
    const evil = `'; DROP TABLE x;--\u0000`;
    expect(encodeDbValue(f('text'), evil)).toEqual({ type: 'text', value: evil });
  });
});

describe('decodeDbRow', () => {
  it('maps stable ids to friendly names, surfaces the revision and drops unknown ids', () => {
    const row = decodeDbRow<Item>(items, {
      fld_id: ID,
      fld_title: 'Hello',
      fld_big: '9007199254740993',
      fld_price: '1.5',
      fld_at: null,
      fld_meta: { k: 1 },
      fld_secret_physical: 'nope',
      _platform_rev: 3,
    });
    expect(row).toEqual({
      id: ID,
      title: 'Hello',
      big: '9007199254740993',
      price: '1.5',
      at: null,
      meta: { k: 1 },
      _platformRev: 3,
    });
  });

  it('rejects malformed rows and impossible shapes', () => {
    expect(() => decodeDbRow(items, null)).toThrow(/Malformed row/);
    expect(() => decodeDbRow(items, [])).toThrow(/Malformed row/);
    expect(() => decodeDbRow(items, { fld_qty: '3' })).toThrow(/Unexpected value shape/);
    expect(() => decodeDbRow(items, { fld_done: 1 })).toThrow(/Unexpected value shape/);
  });
});

describe('createDbClient', () => {
  it('findById encodes the PK literal and returns a friendly row (or null)', async () => {
    const { db, calls } = client([
      { kind: 'row', row: { fld_id: ID, fld_title: 'T', _platform_rev: 1 } },
      { kind: 'row', row: null },
    ]);
    expect(await db.items.findById(ID, { select: ['title', 'id'] })).toEqual({
      id: ID,
      title: 'T',
      _platformRev: 1,
    });
    expect(calls[0]).toEqual({
      op: 'findById',
      table: 'tbl_item',
      id: { type: 'uuid', value: ID },
      select: ['fld_title', 'fld_id'],
    });
    expect(await db.items.findById(ID)).toBeNull();
  });

  it('findMany builds an AND of equality predicates, IS NULL, ordering and paging', async () => {
    const { db, calls } = client([
      { kind: 'rows', rows: [{ fld_title: 'A' }], nextCursor: 'cur' },
      { kind: 'rows', rows: [] },
    ]);
    const page = await db.items.findMany({
      where: { done: false, title: 'A', big: null },
      orderBy: [{ field: 'title', direction: 'desc', nulls: 'last' }, { field: 'qty' }],
      select: ['title'],
      limit: 5,
    });
    expect(page).toEqual({ rows: [{ title: 'A' }], nextCursor: 'cur' });
    expect(calls[0]).toEqual({
      op: 'findMany',
      table: 'tbl_item',
      filter: {
        op: 'and',
        args: [
          { op: 'eq', field: 'fld_done', value: { type: 'boolean', value: false } },
          { op: 'eq', field: 'fld_title', value: { type: 'text', value: 'A' } },
          { op: 'isNull', field: 'fld_big' },
        ],
      },
      orderBy: [
        { field: 'fld_title', direction: 'desc', nulls: 'last' },
        { field: 'fld_qty', direction: 'asc' },
      ],
      select: ['fld_title'],
      limit: 5,
    });
    expect(await db.items.findMany({ cursor: 'cur' })).toEqual({ rows: [] });
    expect(calls[1]).toEqual({ op: 'findMany', table: 'tbl_item', cursor: 'cur' });
  });

  it('merges a raw filter with `where` and passes cursor/limit through', async () => {
    const { db, calls } = client([{ kind: 'rows', rows: [] }]);
    const raw = { op: 'gt', field: 'fld_qty', value: { type: 'integer', value: 2 } };
    await db.items.findMany({ where: { title: 'x' }, filter: raw });
    expect((calls[0] as { filter: unknown }).filter).toEqual({
      op: 'and',
      args: [{ op: 'eq', field: 'fld_title', value: { type: 'text', value: 'x' } }, raw],
    });
  });

  it('create/update send `data` (never `patch`) with encoded literals and options', async () => {
    const { db, calls } = client([
      {
        kind: 'write',
        row: { fld_id: ID, fld_title: 'N', fld_qty: 1, _platform_rev: 1 },
        revision: 1,
      },
      { kind: 'write', row: null, revision: 2 },
    ]);
    const created = await db.items.create(
      { id: ID, title: 'N', qty: 1, price: '2.50', big: null, meta: { a: 1 } },
      {
        idempotencyKey: 'k1',
        outbox: { eventType: 'item.created', payload: { id: ID } },
      },
    );
    expect(created).toEqual({
      row: { id: ID, title: 'N', qty: 1, _platformRev: 1 },
      revision: 1,
    });
    expect(calls[0]).toEqual({
      op: 'create',
      table: 'tbl_item',
      data: {
        fld_id: { type: 'uuid', value: ID },
        fld_title: { type: 'text', value: 'N' },
        fld_qty: { type: 'integer', value: 1 },
        fld_price: { type: 'decimal', value: '2.50' },
        fld_big: { type: 'null' },
        fld_meta: { type: 'json', value: { a: 1 } },
      },
      idempotencyKey: 'k1',
      outbox: { eventType: 'item.created', payload: { id: ID } },
    });

    const updated = await db.items.update(ID, { title: 'M' }, { expectedRevision: 1 });
    expect(updated).toEqual({ row: null, revision: 2 }); // no read grant → no row
    expect(calls[1]).toEqual({
      op: 'update',
      table: 'tbl_item',
      id: { type: 'uuid', value: ID },
      data: { fld_title: { type: 'text', value: 'M' } },
      expectedRevision: '1',
    });
    expect(calls[1]).not.toHaveProperty('patch');
  });

  it('delete and count', async () => {
    const { db, calls } = client([
      { kind: 'write', row: null },
      { kind: 'count', count: 4 },
    ]);
    await db.items.delete(ID, { expectedRevision: '3' });
    expect(calls[0]).toEqual({
      op: 'delete',
      table: 'tbl_item',
      id: { type: 'uuid', value: ID },
      expectedRevision: '3',
    });
    expect(await db.items.count({ where: { done: true } })).toBe(4);
    expect(calls[1]).toEqual({
      op: 'count',
      table: 'tbl_item',
      filter: { op: 'eq', field: 'fld_done', value: { type: 'boolean', value: true } },
    });
  });

  it('refuses unknown fields, bad values and empty writes locally; nothing reaches the handle', async () => {
    const { db, calls } = client([]);
    await expect(db.items.create({ nope: 1 } as never)).rejects.toThrow(/Unknown field "nope"/);
    await expect(db.items.create({ title: 1 } as never)).rejects.toThrow(/expects a string/);
    await expect(db.items.create({})).rejects.toThrow(/at least one field/);
    await expect(db.items.update(ID, {})).rejects.toThrow(/at least one field/);
    await expect(
      db.items.findMany({ where: JSON.parse('{"__proto__":1}') as never }),
    ).rejects.toThrow(/Unknown field/);
    await expect(db.items.findMany({ select: ['ghost' as never] })).rejects.toThrow(/Unknown/);
    await expect(db.items.update(ID, { title: 'x' }, { expectedRevision: 'abc' })).rejects.toThrow(
      /expectedRevision/,
    );
    expect(calls).toEqual([]);
  });

  it('fails closed on a composite primary key and on unexpected gateway results', async () => {
    const composite: DbTableMeta = { ...items, primaryKey: ['id', 'title'] };
    const r = recorder([{ kind: 'rows', rows: [] }]);
    const db = createDbClient<{ items: ItemClient }>(r.handle, { items: composite });
    await expect(db.items.findById(ID)).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect(r.calls).toEqual([]);

    const { db: db2 } = client([{ kind: 'count', count: 1 }, undefined]);
    await expect(db2.items.findById(ID)).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(db2.items.count()).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('propagates gateway errors unchanged', async () => {
    const handle: FunctionDbHandle = {
      async execute() {
        throw new PlatformError('PERMISSION_DENIED', 'You do not have permission to do this');
      },
      table() {
        throw new Error('unused');
      },
    };
    const db = createDbClient<{ items: ItemClient }>(handle, { items });
    await expect(db.items.count()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});
