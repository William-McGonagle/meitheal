import type { PlatformError } from '@meitheal/contracts';
import { describe, expect, it } from 'vitest';
import {
  decodeCursor,
  encodeCursor,
  f,
  fieldIdSchema,
  lit,
  normalizeQuery,
  q,
  tableIdSchema,
} from '../src/index.js';
import { customerSchemaView } from './helpers.js';

const view = customerSchemaView();
const table = tableIdSchema.parse('tbl_customers');

describe('cursor encode/decode', () => {
  it('round-trips a cursor for the same query binding', async () => {
    const query = q.findMany('tbl_customers', {
      filter: f.eq('fld_active', lit.boolean(true)),
      orderBy: [{ field: 'fld_name', direction: 'asc' }],
    });
    const normalized = normalizeQuery(query, { schemaView: view });
    if (normalized.op !== 'findMany') throw new Error('expected findMany');

    const cursor = await encodeCursor({
      table,
      filter: normalized.filter,
      orderBy: normalized.orderBy,
      keys: [
        { field: fieldIdSchema.parse('fld_name'), value: lit.text('Ada') },
        {
          field: fieldIdSchema.parse('fld_id'),
          value: lit.uuid('11111111-1111-4111-8111-111111111111'),
        },
      ],
    });

    const body = await decodeCursor(cursor, {
      table,
      filter: normalized.filter,
      orderBy: normalized.orderBy,
    });
    expect(body.table).toBe(table);
    expect(body.keys).toHaveLength(2);
  });

  it('rejects tampered cursor (digest mismatch)', async () => {
    const query = q.findMany('tbl_customers');
    const normalized = normalizeQuery(query, { schemaView: view });
    if (normalized.op !== 'findMany') throw new Error('expected findMany');

    const cursor = await encodeCursor({
      table,
      orderBy: normalized.orderBy,
      keys: [
        {
          field: fieldIdSchema.parse('fld_id'),
          value: lit.uuid('11111111-1111-4111-8111-111111111111'),
        },
      ],
    });

    // Flip a character in the middle of the base64url payload.
    const chars = cursor.split('');
    const mid = Math.floor(chars.length / 2);
    chars[mid] = chars[mid] === 'A' ? 'B' : 'A';
    const tampered = chars.join('');

    await expect(
      decodeCursor(tampered, { table, orderBy: normalized.orderBy }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' } satisfies Partial<PlatformError>);
  });

  it('rejects cursor replay against a different filter', async () => {
    const a = normalizeQuery(
      q.findMany('tbl_customers', { filter: f.eq('fld_active', lit.boolean(true)) }),
      { schemaView: view },
    );
    const b = normalizeQuery(
      q.findMany('tbl_customers', { filter: f.eq('fld_active', lit.boolean(false)) }),
      { schemaView: view },
    );
    if (a.op !== 'findMany' || b.op !== 'findMany') throw new Error('expected findMany');

    const cursor = await encodeCursor({
      table,
      filter: a.filter,
      orderBy: a.orderBy,
      keys: [
        {
          field: fieldIdSchema.parse('fld_id'),
          value: lit.uuid('11111111-1111-4111-8111-111111111111'),
        },
      ],
    });

    await expect(
      decodeCursor(cursor, { table, filter: b.filter, orderBy: b.orderBy }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('rejects cursor replay against a different ordering', async () => {
    const a = normalizeQuery(
      q.findMany('tbl_customers', { orderBy: [{ field: 'fld_name', direction: 'asc' }] }),
      { schemaView: view },
    );
    const b = normalizeQuery(
      q.findMany('tbl_customers', { orderBy: [{ field: 'fld_name', direction: 'desc' }] }),
      { schemaView: view },
    );
    if (a.op !== 'findMany' || b.op !== 'findMany') throw new Error('expected findMany');

    const cursor = await encodeCursor({
      table,
      orderBy: a.orderBy,
      keys: [
        { field: fieldIdSchema.parse('fld_name'), value: lit.text('Ada') },
        {
          field: fieldIdSchema.parse('fld_id'),
          value: lit.uuid('11111111-1111-4111-8111-111111111111'),
        },
      ],
    });

    await expect(decodeCursor(cursor, { table, orderBy: b.orderBy })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
  });

  it('rejects cursor for a different table', async () => {
    const normalized = normalizeQuery(q.findMany('tbl_customers'), { schemaView: view });
    if (normalized.op !== 'findMany') throw new Error('expected findMany');

    const cursor = await encodeCursor({
      table,
      orderBy: normalized.orderBy,
      keys: [
        {
          field: fieldIdSchema.parse('fld_id'),
          value: lit.uuid('11111111-1111-4111-8111-111111111111'),
        },
      ],
    });

    await expect(
      decodeCursor(cursor, {
        table: tableIdSchema.parse('tbl_other'),
        orderBy: normalized.orderBy,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('rejects malformed base64url', async () => {
    const normalized = normalizeQuery(q.findMany('tbl_customers'), { schemaView: view });
    if (normalized.op !== 'findMany') throw new Error('expected findMany');
    await expect(
      decodeCursor('!!!not-base64!!!', { table, orderBy: normalized.orderBy }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });
});
