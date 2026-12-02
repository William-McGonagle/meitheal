import { describe, expect, it } from 'vitest';
import {
  MAX_AGGREGATES,
  MAX_AST_DEPTH,
  MAX_AST_NODES,
  MAX_INCLUDE_DEPTH,
  MAX_IN_LIST_SIZE,
  MAX_ORDERINGS,
  MAX_PAGE_SIZE,
  MAX_SELECTED_FIELDS,
  MAX_TEXT_LITERAL_LENGTH,
  f,
  filterSchema,
  includeListSchema,
  lit,
  q,
  querySchema,
} from '../src/index.js';
import type { Filter } from '../src/index.js';

describe('limit enforcement at boundaries', () => {
  it('in-list accepts exactly MAX_IN_LIST_SIZE and rejects +1', () => {
    const ok = f.in(
      'fld_name',
      Array.from({ length: MAX_IN_LIST_SIZE }, (_, i) => lit.text(`v${i}`)),
    );
    expect(filterSchema.safeParse(ok).success).toBe(true);
    const over = f.in(
      'fld_name',
      Array.from({ length: MAX_IN_LIST_SIZE + 1 }, (_, i) => lit.text(`v${i}`)),
    );
    expect(filterSchema.safeParse(over).success).toBe(false);
  });

  it('selected fields accepts exactly MAX_SELECTED_FIELDS and rejects +1', () => {
    const fields = Array.from({ length: MAX_SELECTED_FIELDS }, (_, i) => `fld_${i}`);
    // grammar requires letter start — fld_0 is ok
    const ok = q.findMany('tbl_customers', { select: fields });
    expect(querySchema.safeParse(ok).success).toBe(true);
    const over = q.findMany('tbl_customers', {
      select: [...fields, `fld_${MAX_SELECTED_FIELDS}`],
    });
    expect(querySchema.safeParse(over).success).toBe(false);
  });

  it('orderings accepts exactly MAX_ORDERINGS and rejects +1', () => {
    const mk = (n: number) =>
      q.findMany('tbl_customers', {
        orderBy: Array.from({ length: n }, (_, i) => ({
          field: `fld_${i}`,
          direction: 'asc' as const,
        })),
      });
    expect(querySchema.safeParse(mk(MAX_ORDERINGS)).success).toBe(true);
    expect(querySchema.safeParse(mk(MAX_ORDERINGS + 1)).success).toBe(false);
  });

  it('aggregates accepts exactly MAX_AGGREGATES and rejects +1', () => {
    const mk = (n: number) =>
      q.aggregate(
        'tbl_customers',
        Array.from({ length: n }, (_, i) => ({
          fn: 'count' as const,
          alias: `a${i}` as never,
        })),
      );
    expect(querySchema.safeParse(mk(MAX_AGGREGATES)).success).toBe(true);
    expect(querySchema.safeParse(mk(MAX_AGGREGATES + 1)).success).toBe(false);
  });

  it('page size accepts MAX_PAGE_SIZE and rejects +1', () => {
    expect(
      querySchema.safeParse(q.findMany('tbl_customers', { limit: MAX_PAGE_SIZE })).success,
    ).toBe(true);
    expect(
      querySchema.safeParse(q.findMany('tbl_customers', { limit: MAX_PAGE_SIZE + 1 })).success,
    ).toBe(false);
    expect(querySchema.safeParse(q.findMany('tbl_customers', { limit: 0 })).success).toBe(false);
  });

  it('filter depth accepts MAX_AST_DEPTH and rejects +1', () => {
    let filter: Filter = f.eq('fld_name', lit.text('x'));
    for (let i = 1; i < MAX_AST_DEPTH; i++) {
      filter = f.not(filter);
    }
    expect(filterSchema.safeParse(filter).success).toBe(true);
    expect(filterSchema.safeParse(f.not(filter)).success).toBe(false);
  });

  it('filter node count rejects over MAX_AST_NODES', () => {
    const leaves = Array.from({ length: MAX_AST_NODES }, () => f.eq('fld_name', lit.text('x')));
    // wrapping in and adds 1 node → over
    expect(filterSchema.safeParse(f.and(...leaves)).success).toBe(false);
    const almost = leaves.slice(0, MAX_AST_NODES - 1);
    expect(filterSchema.safeParse(f.and(...almost)).success).toBe(true);
  });

  it('include depth accepts MAX_INCLUDE_DEPTH and rejects +1', () => {
    const nest = (depth: number): { reference: never; include?: unknown[] } => {
      if (depth <= 1) return { reference: 'ref_a' as never };
      return { reference: 'ref_a' as never, include: [nest(depth - 1)] };
    };
    expect(includeListSchema.safeParse([nest(MAX_INCLUDE_DEPTH)]).success).toBe(true);
    expect(includeListSchema.safeParse([nest(MAX_INCLUDE_DEPTH + 1)]).success).toBe(false);
  });

  it('rejects text literal over MAX_TEXT_LITERAL_LENGTH', () => {
    const ok = lit.text('a'.repeat(MAX_TEXT_LITERAL_LENGTH));
    expect(
      querySchema.safeParse(q.findMany('tbl_customers', { filter: f.eq('fld_name', ok) })).success,
    ).toBe(true);
    const over = { type: 'text' as const, value: 'a'.repeat(MAX_TEXT_LITERAL_LENGTH + 1) };
    expect(
      querySchema.safeParse(q.findMany('tbl_customers', { filter: f.eq('fld_name', over) }))
        .success,
    ).toBe(false);
  });
});
