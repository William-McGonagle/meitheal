import { isJsonValue, type JsonValue } from '@meitheal/contracts';
import { z } from 'zod';
import {
  MAX_EXPR_DEPTH,
  MAX_EXPR_NODES,
  MAX_LITERAL_STRING_LENGTH,
  MAX_PATH_SEGMENTS,
  MAX_STRING_CONCAT_LEN,
  PATH_SEGMENT_PATTERN,
  STEP_ID_PATTERN,
  VAR_NAME_PATTERN,
} from './limits.js';

/**
 * Bounded declarative expression AST.
 * No code strings, no eval — only literals, path refs, and closed operators.
 */

export type ExprLiteral = string | number | boolean | null;

export type Expr =
  | { readonly op: 'lit'; readonly value: ExprLiteral }
  | { readonly op: 'ref'; readonly path: string }
  | { readonly op: 'eq'; readonly args: readonly [Expr, Expr] }
  | { readonly op: 'ne'; readonly args: readonly [Expr, Expr] }
  | { readonly op: 'lt'; readonly args: readonly [Expr, Expr] }
  | { readonly op: 'gt'; readonly args: readonly [Expr, Expr] }
  | { readonly op: 'lte'; readonly args: readonly [Expr, Expr] }
  | { readonly op: 'gte'; readonly args: readonly [Expr, Expr] }
  | { readonly op: 'and'; readonly args: readonly Expr[] }
  | { readonly op: 'or'; readonly args: readonly Expr[] }
  | { readonly op: 'not'; readonly arg: Expr }
  | { readonly op: 'exists'; readonly arg: Expr }
  | { readonly op: 'coalesce'; readonly args: readonly Expr[] }
  | { readonly op: 'concat'; readonly args: readonly Expr[] }
  | { readonly op: 'add'; readonly args: readonly [Expr, Expr] }
  | { readonly op: 'sub'; readonly args: readonly [Expr, Expr] }
  | { readonly op: 'mul'; readonly args: readonly [Expr, Expr] }
  | { readonly op: 'div'; readonly args: readonly [Expr, Expr] }
  | { readonly op: 'object'; readonly fields: Readonly<Record<string, Expr>> }
  | { readonly op: 'array'; readonly items: readonly Expr[] };

const litScalar = z.union([
  z.string().max(MAX_LITERAL_STRING_LENGTH),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

type ExprZod = z.ZodType<Expr>;

const exprInner: ExprZod = z.lazy(() =>
  z.discriminatedUnion('op', [
    z.object({ op: z.literal('lit'), value: litScalar }).strict(),
    z.object({ op: z.literal('ref'), path: z.string().min(1).max(512) }).strict(),
    z.object({ op: z.literal('eq'), args: z.tuple([exprInner, exprInner]) }).strict(),
    z.object({ op: z.literal('ne'), args: z.tuple([exprInner, exprInner]) }).strict(),
    z.object({ op: z.literal('lt'), args: z.tuple([exprInner, exprInner]) }).strict(),
    z.object({ op: z.literal('gt'), args: z.tuple([exprInner, exprInner]) }).strict(),
    z.object({ op: z.literal('lte'), args: z.tuple([exprInner, exprInner]) }).strict(),
    z.object({ op: z.literal('gte'), args: z.tuple([exprInner, exprInner]) }).strict(),
    z
      .object({
        op: z.literal('and'),
        args: z.array(exprInner).min(1).max(MAX_EXPR_NODES),
      })
      .strict(),
    z
      .object({
        op: z.literal('or'),
        args: z.array(exprInner).min(1).max(MAX_EXPR_NODES),
      })
      .strict(),
    z.object({ op: z.literal('not'), arg: exprInner }).strict(),
    z.object({ op: z.literal('exists'), arg: exprInner }).strict(),
    z
      .object({
        op: z.literal('coalesce'),
        args: z.array(exprInner).min(1).max(MAX_EXPR_NODES),
      })
      .strict(),
    z
      .object({
        op: z.literal('concat'),
        args: z.array(exprInner).min(1).max(MAX_EXPR_NODES),
      })
      .strict(),
    z.object({ op: z.literal('add'), args: z.tuple([exprInner, exprInner]) }).strict(),
    z.object({ op: z.literal('sub'), args: z.tuple([exprInner, exprInner]) }).strict(),
    z.object({ op: z.literal('mul'), args: z.tuple([exprInner, exprInner]) }).strict(),
    z.object({ op: z.literal('div'), args: z.tuple([exprInner, exprInner]) }).strict(),
    z
      .object({
        op: z.literal('object'),
        fields: z.record(z.string().min(1).max(64), exprInner),
      })
      .strict(),
    z
      .object({
        op: z.literal('array'),
        items: z.array(exprInner).max(MAX_EXPR_NODES),
      })
      .strict(),
  ]),
) as ExprZod;

export const exprSchema: z.ZodType<Expr> = exprInner;

/** Authoring helpers — produce AST nodes; never evaluate strings as code. */
export const expr = {
  lit: (value: ExprLiteral): Expr => ({ op: 'lit', value }),
  ref: (path: string): Expr => ({ op: 'ref', path }),
  eq: (a: Expr, b: Expr): Expr => ({ op: 'eq', args: [a, b] }),
  ne: (a: Expr, b: Expr): Expr => ({ op: 'ne', args: [a, b] }),
  lt: (a: Expr, b: Expr): Expr => ({ op: 'lt', args: [a, b] }),
  gt: (a: Expr, b: Expr): Expr => ({ op: 'gt', args: [a, b] }),
  lte: (a: Expr, b: Expr): Expr => ({ op: 'lte', args: [a, b] }),
  gte: (a: Expr, b: Expr): Expr => ({ op: 'gte', args: [a, b] }),
  and: (...args: Expr[]): Expr => ({ op: 'and', args }),
  or: (...args: Expr[]): Expr => ({ op: 'or', args }),
  not: (arg: Expr): Expr => ({ op: 'not', arg }),
  exists: (arg: Expr): Expr => ({ op: 'exists', arg }),
  coalesce: (...args: Expr[]): Expr => ({ op: 'coalesce', args }),
  concat: (...args: Expr[]): Expr => ({ op: 'concat', args }),
  add: (a: Expr, b: Expr): Expr => ({ op: 'add', args: [a, b] }),
  sub: (a: Expr, b: Expr): Expr => ({ op: 'sub', args: [a, b] }),
  mul: (a: Expr, b: Expr): Expr => ({ op: 'mul', args: [a, b] }),
  div: (a: Expr, b: Expr): Expr => ({ op: 'div', args: [a, b] }),
  object: (fields: Readonly<Record<string, Expr>>): Expr => ({ op: 'object', fields }),
  array: (...items: Expr[]): Expr => ({ op: 'array', items }),
} as const;

export function measureExprDepth(node: Expr): number {
  switch (node.op) {
    case 'lit':
    case 'ref':
      return 1;
    case 'not':
    case 'exists':
      return 1 + measureExprDepth(node.arg);
    case 'and':
    case 'or':
    case 'coalesce':
    case 'concat':
      return 1 + Math.max(0, ...node.args.map(measureExprDepth));
    case 'eq':
    case 'ne':
    case 'lt':
    case 'gt':
    case 'lte':
    case 'gte':
    case 'add':
    case 'sub':
    case 'mul':
    case 'div':
      return 1 + Math.max(measureExprDepth(node.args[0]), measureExprDepth(node.args[1]));
    case 'object': {
      const depths = Object.values(node.fields).map(measureExprDepth);
      return 1 + Math.max(0, ...depths);
    }
    case 'array':
      return 1 + Math.max(0, ...node.items.map(measureExprDepth));
  }
}

export function countExprNodes(node: Expr): number {
  switch (node.op) {
    case 'lit':
    case 'ref':
      return 1;
    case 'not':
    case 'exists':
      return 1 + countExprNodes(node.arg);
    case 'and':
    case 'or':
    case 'coalesce':
    case 'concat':
      return 1 + node.args.reduce((n, a) => n + countExprNodes(a), 0);
    case 'eq':
    case 'ne':
    case 'lt':
    case 'gt':
    case 'lte':
    case 'gte':
    case 'add':
    case 'sub':
    case 'mul':
    case 'div':
      return 1 + countExprNodes(node.args[0]) + countExprNodes(node.args[1]);
    case 'object':
      return 1 + Object.values(node.fields).reduce((n, child) => n + countExprNodes(child), 0);
    case 'array':
      return 1 + node.items.reduce((n, child) => n + countExprNodes(child), 0);
  }
}

export type PathRoot = 'input' | 'vars' | 'event' | 'steps';

export interface ParsedPath {
  readonly root: PathRoot;
  /** For `steps.<id>.output…`, the step id. */
  readonly stepId?: string;
  readonly segments: readonly string[];
}

/**
 * Validate and parse a dotted path.
 * Allowed roots: `input`, `vars`, `event`, `steps.<stepId>.output`.
 */
export function parsePath(
  path: string,
): { ok: true; value: ParsedPath } | { ok: false; message: string } {
  if (typeof path !== 'string' || path.length === 0) {
    return { ok: false, message: 'path must be a non-empty string' };
  }
  if (path.includes('..') || path.includes('/') || path.includes('\\')) {
    return { ok: false, message: 'path must use single-dot segments only' };
  }
  const parts = path.split('.');
  if (parts.length > MAX_PATH_SEGMENTS + 3) {
    return { ok: false, message: `path exceeds ${MAX_PATH_SEGMENTS} segments` };
  }
  const root = parts[0];
  if (root === 'input' || root === 'vars' || root === 'event') {
    const segments = parts.slice(1);
    for (const seg of segments) {
      if (!PATH_SEGMENT_PATTERN.test(seg)) {
        return { ok: false, message: `invalid path segment "${seg}"` };
      }
    }
    if (root === 'vars' && segments[0] !== undefined && !VAR_NAME_PATTERN.test(segments[0])) {
      return { ok: false, message: `invalid variable name "${segments[0]}"` };
    }
    return { ok: true, value: { root, segments } };
  }
  if (root === 'steps') {
    if (parts.length < 3 || parts[2] !== 'output') {
      return {
        ok: false,
        message: 'steps refs must be steps.<stepId>.output[.<field>…]',
      };
    }
    const stepId = parts[1]!;
    if (!STEP_ID_PATTERN.test(stepId)) {
      return { ok: false, message: `invalid step id in path "${stepId}"` };
    }
    const segments = parts.slice(3);
    for (const seg of segments) {
      if (!PATH_SEGMENT_PATTERN.test(seg)) {
        return { ok: false, message: `invalid path segment "${seg}"` };
      }
    }
    return { ok: true, value: { root: 'steps', stepId, segments } };
  }
  return { ok: false, message: `unknown path root "${String(root)}"` };
}

export interface ExprEvalContext {
  readonly input: JsonValue;
  readonly vars: Readonly<Record<string, JsonValue>>;
  readonly event: JsonValue | undefined;
  readonly steps: Readonly<
    Record<string, { readonly output?: JsonValue; readonly status: string }>
  >;
}

function readPath(ctx: ExprEvalContext, parsed: ParsedPath): JsonValue | undefined {
  let cur: JsonValue | undefined;
  if (parsed.root === 'input') {
    cur = ctx.input;
  } else if (parsed.root === 'vars') {
    const name = parsed.segments[0];
    if (name === undefined) return { ...(ctx.vars as Record<string, JsonValue>) };
    cur = ctx.vars[name];
    return descend(cur, parsed.segments.slice(1));
  } else if (parsed.root === 'event') {
    cur = ctx.event;
  } else {
    const sid = parsed.stepId!;
    const step = ctx.steps[sid];
    if (!step || !('output' in step)) return undefined;
    cur = step.output;
  }
  return descend(cur, parsed.segments);
}

function descend(value: JsonValue | undefined, segments: readonly string[]): JsonValue | undefined {
  let cur = value;
  for (const seg of segments) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
      continue;
    }
    if (typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, JsonValue>)[seg];
  }
  return cur;
}

export type ExprEvalResult =
  | { readonly ok: true; readonly value: JsonValue | undefined }
  | { readonly ok: false; readonly message: string };

/**
 * Pure expression evaluator. Strings are data only — never evaluated as code.
 */
export function evalExpr(node: Expr, ctx: ExprEvalContext): ExprEvalResult {
  const depth = measureExprDepth(node);
  if (depth > MAX_EXPR_DEPTH) {
    return { ok: false, message: `expression exceeds depth ${MAX_EXPR_DEPTH}` };
  }
  const nodes = countExprNodes(node);
  if (nodes > MAX_EXPR_NODES) {
    return { ok: false, message: `expression exceeds ${MAX_EXPR_NODES} nodes` };
  }
  return evalNode(node, ctx);
}

function evalNode(node: Expr, ctx: ExprEvalContext): ExprEvalResult {
  switch (node.op) {
    case 'lit':
      return { ok: true, value: node.value };
    case 'ref': {
      const parsed = parsePath(node.path);
      if (!parsed.ok) return { ok: false, message: parsed.message };
      return { ok: true, value: readPath(ctx, parsed.value) };
    }
    case 'eq':
    case 'ne':
    case 'lt':
    case 'gt':
    case 'lte':
    case 'gte': {
      const a = evalNode(node.args[0], ctx);
      if (!a.ok) return a;
      const b = evalNode(node.args[1], ctx);
      if (!b.ok) return b;
      return { ok: true, value: compare(node.op, a.value, b.value) };
    }
    case 'and': {
      for (const arg of node.args) {
        const r = evalNode(arg, ctx);
        if (!r.ok) return r;
        if (!truthy(r.value)) return { ok: true, value: false };
      }
      return { ok: true, value: true };
    }
    case 'or': {
      for (const arg of node.args) {
        const r = evalNode(arg, ctx);
        if (!r.ok) return r;
        if (truthy(r.value)) return { ok: true, value: true };
      }
      return { ok: true, value: false };
    }
    case 'not': {
      const r = evalNode(node.arg, ctx);
      if (!r.ok) return r;
      return { ok: true, value: !truthy(r.value) };
    }
    case 'exists': {
      const r = evalNode(node.arg, ctx);
      if (!r.ok) return r;
      return { ok: true, value: r.value !== undefined && r.value !== null };
    }
    case 'coalesce': {
      for (const arg of node.args) {
        const r = evalNode(arg, ctx);
        if (!r.ok) return r;
        if (r.value !== undefined && r.value !== null) return { ok: true, value: r.value };
      }
      return { ok: true, value: null };
    }
    case 'concat': {
      let out = '';
      for (const arg of node.args) {
        const r = evalNode(arg, ctx);
        if (!r.ok) return r;
        if (r.value === undefined || r.value === null) continue;
        if (
          typeof r.value !== 'string' &&
          typeof r.value !== 'number' &&
          typeof r.value !== 'boolean'
        ) {
          return { ok: false, message: 'concat operands must be string/number/boolean' };
        }
        out += String(r.value);
        if (out.length > MAX_STRING_CONCAT_LEN) {
          return { ok: false, message: `concat exceeds ${MAX_STRING_CONCAT_LEN} characters` };
        }
      }
      return { ok: true, value: out };
    }
    case 'add':
    case 'sub':
    case 'mul':
    case 'div': {
      const a = evalNode(node.args[0], ctx);
      if (!a.ok) return a;
      const b = evalNode(node.args[1], ctx);
      if (!b.ok) return b;
      if (typeof a.value !== 'number' || typeof b.value !== 'number') {
        return { ok: false, message: `${node.op} requires numbers` };
      }
      if (!Number.isFinite(a.value) || !Number.isFinite(b.value)) {
        return { ok: false, message: `${node.op} requires finite numbers` };
      }
      let result: number;
      switch (node.op) {
        case 'add':
          result = a.value + b.value;
          break;
        case 'sub':
          result = a.value - b.value;
          break;
        case 'mul':
          result = a.value * b.value;
          break;
        case 'div':
          if (b.value === 0) return { ok: false, message: 'division by zero' };
          result = a.value / b.value;
          break;
      }
      if (!Number.isFinite(result) || (Number.isInteger(result) && !Number.isSafeInteger(result))) {
        return { ok: false, message: 'arithmetic overflow' };
      }
      return { ok: true, value: result };
    }
    case 'object': {
      const out: Record<string, JsonValue> = {};
      for (const [key, child] of Object.entries(node.fields)) {
        const r = evalNode(child, ctx);
        if (!r.ok) return r;
        if (r.value === undefined) continue;
        if (!isJsonValue(r.value)) {
          return { ok: false, message: `non-JSON value at object field "${key}"` };
        }
        out[key] = r.value;
      }
      return { ok: true, value: out };
    }
    case 'array': {
      const out: JsonValue[] = [];
      for (const child of node.items) {
        const r = evalNode(child, ctx);
        if (!r.ok) return r;
        if (r.value === undefined) {
          out.push(null);
        } else if (!isJsonValue(r.value)) {
          return { ok: false, message: 'non-JSON array item' };
        } else {
          out.push(r.value);
        }
      }
      return { ok: true, value: out };
    }
  }
}

function truthy(v: JsonValue | undefined): boolean {
  return !(v === undefined || v === null || v === false || v === 0 || v === '');
}

function compare(
  op: 'eq' | 'ne' | 'lt' | 'gt' | 'lte' | 'gte',
  a: JsonValue | undefined,
  b: JsonValue | undefined,
): boolean {
  if (op === 'eq') return Object.is(a, b) || (a === null && b === null) || jsonEqual(a, b);
  if (op === 'ne') return !compare('eq', a, b);
  if (typeof a !== 'number' || typeof b !== 'number') return false;
  switch (op) {
    case 'lt':
      return a < b;
    case 'gt':
      return a > b;
    case 'lte':
      return a <= b;
    case 'gte':
      return a >= b;
  }
}

function jsonEqual(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return a === b;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const ao = a as Record<string, JsonValue>;
  const bo = b as Record<string, JsonValue>;
  const ak = Object.keys(ao).sort();
  const bk = Object.keys(bo).sort();
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    if (ak[i] !== bk[i]) return false;
    if (!jsonEqual(ao[ak[i]!], bo[bk[i]!])) return false;
  }
  return true;
}

/** Collect step ids and variable names referenced by an expression. */
export function collectExprRefs(node: Expr): {
  stepIds: Set<string>;
  varNames: Set<string>;
  pathErrors: string[];
} {
  const stepIds = new Set<string>();
  const varNames = new Set<string>();
  const pathErrors: string[] = [];

  const walk = (n: Expr): void => {
    switch (n.op) {
      case 'lit':
        return;
      case 'ref': {
        const parsed = parsePath(n.path);
        if (!parsed.ok) {
          pathErrors.push(parsed.message);
          return;
        }
        if (parsed.value.root === 'steps' && parsed.value.stepId) {
          stepIds.add(parsed.value.stepId);
        }
        if (parsed.value.root === 'vars' && parsed.value.segments[0]) {
          varNames.add(parsed.value.segments[0]);
        }
        return;
      }
      case 'not':
      case 'exists':
        walk(n.arg);
        return;
      case 'and':
      case 'or':
      case 'coalesce':
      case 'concat':
        for (const a of n.args) walk(a);
        return;
      case 'eq':
      case 'ne':
      case 'lt':
      case 'gt':
      case 'lte':
      case 'gte':
      case 'add':
      case 'sub':
      case 'mul':
      case 'div':
        walk(n.args[0]);
        walk(n.args[1]);
        return;
      case 'object':
        for (const child of Object.values(n.fields)) walk(child);
        return;
      case 'array':
        for (const child of n.items) walk(child);
        return;
    }
  };
  walk(node);
  return { stepIds, varNames, pathErrors };
}
