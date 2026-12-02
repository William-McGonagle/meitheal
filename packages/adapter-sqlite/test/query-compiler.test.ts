import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import {
  compileQuery,
  escapeLikePattern,
  QUERY_LIKE_ESCAPE,
  quoteIdentifier,
  REVISION_COLUMN,
} from '../src/index.js';
import {
  F_ACTIVE,
  F_AMOUNT,
  F_ID,
  F_NAME,
  F_OWNER,
  F_QTY,
  TABLE,
  q,
  samplePhysical,
  tid,
} from './query-test-helpers.js';

const physical = samplePhysical();
const tName = quoteIdentifier(physical.tables[TABLE]!.table);
const cId = quoteIdentifier(F_ID);
const cName = quoteIdentifier(F_NAME);
const cAmt = quoteIdentifier(F_AMOUNT);
const cRev = quoteIdentifier(REVISION_COLUMN);

describe('compileQuery — reads', () => {
  it('compiles findById with placeholders only', async () => {
    const compiled = await compileQuery(
      q({ op: 'findById', table: TABLE, id: tid('a1') }),
      physical,
    );
    expect(compiled.sql).toContain(`FROM ${tName}`);
    expect(compiled.sql).toContain(`${cId} = ?`);
    expect(compiled.sql).toContain(cRev);
    expect(compiled.params).toEqual(['a1']);
    expect(compiled.sql).not.toContain('a1');
  });

  it('compiles findMany filters, order, and limit+1', async () => {
    const compiled = await compileQuery(
      q({
        op: 'findMany',
        table: TABLE,
        filter: { op: 'eq', field: F_OWNER, value: tid('u1') },
        orderBy: [{ field: F_NAME, direction: 'asc' }],
        limit: 10,
      }),
      physical,
    );
    expect(compiled.sql).toMatch(/ORDER BY .+ ASC NULLS FIRST/);
    expect(compiled.sql).toContain('LIMIT ?');
    expect(compiled.params.at(-1)).toBe(11);
    expect(compiled.shape.kind).toBe('findMany');
  });

  it('emulates NULLS FIRST/LAST explicitly', async () => {
    const asc = await compileQuery(
      q({
        op: 'findMany',
        table: TABLE,
        orderBy: [{ field: F_NAME, direction: 'asc' }],
      }),
      physical,
    );
    expect(asc.sql).toContain('NULLS FIRST');
    const desc = await compileQuery(
      q({
        op: 'findMany',
        table: TABLE,
        orderBy: [{ field: F_NAME, direction: 'desc' }],
      }),
      physical,
    );
    expect(desc.sql).toContain('NULLS LAST');
  });

  it('compiles LIKE with escaped metacharacters and ESCAPE clause', async () => {
    const needle = 'a%b_c\\d';
    const compiled = await compileQuery(
      q({
        op: 'findMany',
        table: TABLE,
        filter: {
          op: 'contains',
          field: F_NAME,
          value: { type: 'text', value: needle },
        },
      }),
      physical,
    );
    expect(compiled.sql).toContain('LIKE ? ESCAPE ?');
    expect(compiled.params[0]).toBe(`%${escapeLikePattern(needle)}%`);
    expect(compiled.params[1]).toBe(QUERY_LIKE_ESCAPE);
    expect(compiled.sql).not.toContain(needle);
  });

  it('ASCII-folds for caseSensitive:false', async () => {
    const compiled = await compileQuery(
      q({
        op: 'findMany',
        table: TABLE,
        filter: {
          op: 'startsWith',
          field: F_NAME,
          value: { type: 'text', value: 'AbC' },
          caseSensitive: false,
        },
      }),
      physical,
    );
    expect(compiled.sql).toContain(`LOWER(${cName}) LIKE ?`);
    expect(compiled.params[0]).toBe('abc%');
  });

  it('compiles count and aggregate', async () => {
    const count = await compileQuery(
      q({ op: 'count', table: TABLE, filter: { op: 'isNull', field: F_QTY } }),
      physical,
    );
    expect(count.sql).toContain('COUNT(*)');
    expect(count.shape.kind).toBe('count');

    const agg = await compileQuery(
      q({
        op: 'aggregate',
        table: TABLE,
        aggregates: [
          { fn: 'sum', alias: 's', field: F_AMOUNT },
          { fn: 'count', alias: 'c' },
        ],
      }),
      physical,
    );
    expect(agg.shape.kind).toBe('aggregate');
    if (agg.shape.kind === 'aggregate') {
      expect(agg.shape.decimalFold.some((p) => p.kind === 'fold' && p.fn === 'sum')).toBe(true);
    }
  });

  it('rejects unknown table/field and json compare', async () => {
    await expect(
      compileQuery(q({ op: 'findById', table: 'tbl_nope', id: tid('x') }), physical),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(
      compileQuery(
        q({
          op: 'findMany',
          table: TABLE,
          filter: { op: 'eq', field: 'fld_missing', value: tid('x') },
        }),
        physical,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(
      compileQuery(
        q({
          op: 'findMany',
          table: TABLE,
          filter: { op: 'eq', field: 'fld_meta', value: { type: 'json', value: {} } },
        }),
        physical,
      ),
    ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });

  it('denies disallowed fields without dropping them', async () => {
    await expect(
      compileQuery(
        q({
          op: 'findMany',
          table: TABLE,
          select: [F_NAME],
        }),
        physical,
        { allowedFields: [F_ID] },
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    await expect(
      compileQuery(
        q({
          op: 'findMany',
          table: TABLE,
          filter: { op: 'eq', field: F_NAME, value: tid('x') },
        }),
        physical,
        { allowedFields: [F_ID] },
      ),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});

describe('compileQuery — writes', () => {
  it('compiles create/update/delete with revision bump and conditional WHERE', async () => {
    const create = await compileQuery(
      q({
        op: 'create',
        table: TABLE,
        data: {
          [F_ID]: tid('1'),
          [F_OWNER]: tid('u'),
          [F_ACTIVE]: { type: 'boolean', value: true },
        },
      }),
      physical,
    );
    expect(create.sql.startsWith('INSERT INTO')).toBe(true);
    expect(create.params.includes(1)).toBe(true);
    expect(create.sql).not.toContain("'1'");

    const update = await compileQuery(
      q({
        op: 'update',
        table: TABLE,
        id: tid('1'),
        data: { [F_NAME]: tid('n') },
        expectedRevision: '3',
      }),
      physical,
    );
    expect(update.sql).toContain(`${cRev} = ${cRev} + 1`);
    expect(update.sql).toContain(`${cRev} = ?`);
    expect(update.params).toContain(3);

    const del = await compileQuery(
      q({
        op: 'delete',
        table: TABLE,
        id: tid('1'),
        expectedRevision: '2',
      }),
      physical,
    );
    expect(del.sql.startsWith('DELETE FROM')).toBe(true);
    expect(del.params).toEqual(['1', 2]);
  });

  it('AND-s rowFilter into update WHERE', async () => {
    const compiled = await compileQuery(
      q({
        op: 'update',
        table: TABLE,
        id: tid('1'),
        data: { [F_NAME]: tid('n') },
      }),
      physical,
      {
        rowFilter: { op: 'eq', field: F_OWNER, value: { ref: 'actor.userId' } },
        predicateContext: { userId: 'alice' },
      },
    );
    expect(compiled.sql).toContain(`${quoteIdentifier(F_OWNER)} = ?`);
    expect(compiled.params).toContain('alice');
  });
});

describe('compileQuery — decimal compare uses scaled key', () => {
  it('compares decimals via scaled integer expression, not raw TEXT', async () => {
    const compiled = await compileQuery(
      q({
        op: 'findMany',
        table: TABLE,
        filter: {
          op: 'gt',
          field: F_AMOUNT,
          value: { type: 'decimal', value: '9.5' },
        },
      }),
      physical,
    );
    expect(compiled.sql).toContain(cAmt);
    expect(compiled.sql).not.toContain('9.5');
    expect(typeof compiled.params[0] === 'bigint' || typeof compiled.params[0] === 'number').toBe(
      true,
    );
  });
});

describe('compileQuery — tampered cursor', () => {
  it('rejects mismatched cursor as VALIDATION_FAILED', async () => {
    await expect(
      compileQuery(q({ op: 'findMany', table: TABLE, cursor: 'not-a-valid-cursor' }), physical),
    ).rejects.toBeInstanceOf(PlatformError);
    await expect(
      compileQuery(q({ op: 'findMany', table: TABLE, cursor: 'not-a-valid-cursor' }), physical),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});
