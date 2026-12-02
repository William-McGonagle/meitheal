import { describe, expect, it } from 'vitest';
import {
  buildCountQuery,
  buildPageQuery,
  canLoadMore,
  isSortableFieldType,
  MAX_PAGES,
  MAX_ROWS,
  PAGE_SIZE,
} from '../src/records-query';

describe('records-query builders', () => {
  it('builds count and page queries with optional cursor / orderBy / select', () => {
    expect(buildCountQuery('tbl_customer')).toEqual({ op: 'count', table: 'tbl_customer' });

    expect(buildPageQuery({ table: 'tbl_customer' })).toEqual({
      op: 'findMany',
      table: 'tbl_customer',
      limit: PAGE_SIZE,
    });

    expect(
      buildPageQuery({
        table: 'tbl_customer',
        cursor: 'abc',
        select: ['fld_id'],
        orderBy: { field: 'fld_id', direction: 'desc' },
        limit: 10,
      }),
    ).toEqual({
      op: 'findMany',
      table: 'tbl_customer',
      limit: 10,
      cursor: 'abc',
      select: ['fld_id'],
      orderBy: [{ field: 'fld_id', direction: 'desc' }],
    });

    expect(buildPageQuery({ table: 't', cursor: '' }).cursor).toBeUndefined();
  });

  it('allows only simple sortable field kinds', () => {
    for (const kind of ['text', 'integer', 'timestamp', 'date', 'uuid', 'boolean', 'enum']) {
      expect(isSortableFieldType(kind)).toBe(true);
    }
    for (const kind of ['json', 'decimal', 'bigint']) {
      expect(isSortableFieldType(kind)).toBe(false);
    }
  });

  it('bounds load-more by cursor, page count and row count', () => {
    expect(canLoadMore({ pagesLoaded: 1, rowsLoaded: 25, nextCursor: 'next' })).toBe(true);
    expect(canLoadMore({ pagesLoaded: 1, rowsLoaded: 25, nextCursor: undefined })).toBe(false);
    expect(canLoadMore({ pagesLoaded: MAX_PAGES, rowsLoaded: 25, nextCursor: 'next' })).toBe(false);
    expect(canLoadMore({ pagesLoaded: 1, rowsLoaded: MAX_ROWS, nextCursor: 'next' })).toBe(false);
  });
});
