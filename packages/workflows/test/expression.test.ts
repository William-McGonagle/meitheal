import { describe, expect, it } from 'vitest';
import {
  countExprNodes,
  evalExpr,
  expr,
  measureExprDepth,
  parsePath,
  MAX_EXPR_DEPTH,
  MAX_STRING_CONCAT_LEN,
} from '../src/index.js';

const emptyCtx = {
  input: { a: 1, nested: { b: 'x' } },
  vars: { v: 2 },
  event: { payload: { id: 'e1' } },
  steps: { s1: { status: 'succeeded', output: { out: 9 } } },
};

describe('expression AST', () => {
  it('evaluates literals and refs', () => {
    expect(evalExpr(expr.lit(null), emptyCtx)).toEqual({ ok: true, value: null });
    expect(evalExpr(expr.ref('input.a'), emptyCtx)).toEqual({ ok: true, value: 1 });
    expect(evalExpr(expr.ref('input.nested.b'), emptyCtx)).toEqual({ ok: true, value: 'x' });
    expect(evalExpr(expr.ref('vars.v'), emptyCtx)).toEqual({ ok: true, value: 2 });
    expect(evalExpr(expr.ref('event.payload.id'), emptyCtx)).toEqual({ ok: true, value: 'e1' });
    expect(evalExpr(expr.ref('steps.s1.output.out'), emptyCtx)).toEqual({ ok: true, value: 9 });
  });

  it('comparisons and boolean ops', () => {
    expect(evalExpr(expr.eq(expr.lit(1), expr.lit(1)), emptyCtx)).toEqual({
      ok: true,
      value: true,
    });
    expect(evalExpr(expr.ne(expr.lit(1), expr.lit(2)), emptyCtx)).toEqual({
      ok: true,
      value: true,
    });
    expect(evalExpr(expr.lt(expr.lit(1), expr.lit(2)), emptyCtx)).toEqual({
      ok: true,
      value: true,
    });
    expect(evalExpr(expr.gt(expr.lit(2), expr.lit(1)), emptyCtx)).toEqual({
      ok: true,
      value: true,
    });
    expect(evalExpr(expr.and(expr.lit(true), expr.lit(false)), emptyCtx)).toEqual({
      ok: true,
      value: false,
    });
    expect(evalExpr(expr.or(expr.lit(false), expr.lit(true)), emptyCtx)).toEqual({
      ok: true,
      value: true,
    });
    expect(evalExpr(expr.not(expr.lit(false)), emptyCtx)).toEqual({ ok: true, value: true });
  });

  it('exists coalesce concat arithmetic object array', () => {
    expect(evalExpr(expr.exists(expr.ref('input.missing')), emptyCtx)).toEqual({
      ok: true,
      value: false,
    });
    expect(evalExpr(expr.coalesce(expr.ref('input.missing'), expr.lit('d')), emptyCtx)).toEqual({
      ok: true,
      value: 'd',
    });
    expect(evalExpr(expr.concat(expr.lit('a'), expr.lit(1)), emptyCtx)).toEqual({
      ok: true,
      value: 'a1',
    });
    expect(evalExpr(expr.add(expr.lit(2), expr.lit(3)), emptyCtx)).toEqual({
      ok: true,
      value: 5,
    });
    expect(evalExpr(expr.sub(expr.lit(5), expr.lit(3)), emptyCtx)).toEqual({
      ok: true,
      value: 2,
    });
    expect(evalExpr(expr.mul(expr.lit(2), expr.lit(4)), emptyCtx)).toEqual({
      ok: true,
      value: 8,
    });
    expect(evalExpr(expr.div(expr.lit(8), expr.lit(2)), emptyCtx)).toEqual({
      ok: true,
      value: 4,
    });
    expect(evalExpr(expr.object({ x: expr.lit(1) }), emptyCtx)).toEqual({
      ok: true,
      value: { x: 1 },
    });
    expect(evalExpr(expr.array(expr.lit(1), expr.lit(2)), emptyCtx)).toEqual({
      ok: true,
      value: [1, 2],
    });
  });

  it('rejects division by zero', () => {
    expect(evalExpr(expr.div(expr.lit(1), expr.lit(0)), emptyCtx).ok).toBe(false);
  });

  it('rejects oversized concat', () => {
    const big = 'x'.repeat(MAX_STRING_CONCAT_LEN);
    const r = evalExpr(expr.concat(expr.lit(big), expr.lit('y')), emptyCtx);
    expect(r.ok).toBe(false);
  });

  it('rejects hostile / oversized depth', () => {
    let e = expr.lit(true);
    for (let i = 0; i < MAX_EXPR_DEPTH + 2; i++) e = expr.not(e);
    expect(measureExprDepth(e)).toBeGreaterThan(MAX_EXPR_DEPTH);
    expect(evalExpr(e, emptyCtx).ok).toBe(false);
  });

  it('parsePath rejects traversal and code-like paths', () => {
    expect(parsePath('input/../x').ok).toBe(false);
    expect(parsePath('input.foo;bar').ok).toBe(false);
    expect(parsePath('eval(process)').ok).toBe(false);
    expect(parsePath('steps.bad').ok).toBe(false); // needs steps.id.output
    expect(parsePath('steps.ok_step.output.x').ok).toBe(true);
  });

  it('strings are data — never evaluated as code', () => {
    const r = evalExpr(expr.lit('1 + 1; process.exit(1)'), emptyCtx);
    expect(r).toEqual({ ok: true, value: '1 + 1; process.exit(1)' });
    const r2 = evalExpr(expr.ref('input.a'), {
      ...emptyCtx,
      input: { a: 'globalThis' },
    });
    expect(r2).toEqual({ ok: true, value: 'globalThis' });
  });

  it('countExprNodes is accurate', () => {
    const e = expr.and(expr.lit(true), expr.eq(expr.lit(1), expr.lit(2)));
    expect(countExprNodes(e)).toBe(5);
  });
});
