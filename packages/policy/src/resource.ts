import { z } from 'zod';

/**
 * Stable resource ID grammar (exact resources):
 *
 *   workspace
 *   workspace/logs | workspace/users | workspace/databases | workspace/schemas
 *   | workspace/apps | workspace/releases | workspace/functions | workspace/interfaces
 *   | workspace/workflows
 *   (administrative areas of the workspace)
 *   db/<alias>
 *   db/<alias>/table/<tableId>
 *   function/<fnId>
 *   interface/<id>
 *
 * Grant patterns may additionally use a single trailing `/*` wildcard:
 *   <exact>/*
 *   db/*
 *   function/*
 *   interface/*
 *
 * Wildcard matching is segment-boundary safe: `db/a/*` matches `db/a` and
 * `db/a/table/x` but NEVER `db/ab/table/x`.
 */

/** Database alias / table segment: lowercase start, then [a-z0-9_-], max 48. */
const SEGMENT = /^[a-z][a-z0-9_-]{0,47}$/;

/** Function / interface slug: dotted lowercase segments (mirrors contracts FunctionId). */
const SLUG = /^[a-z][a-z0-9-]{0,63}(\.[a-z][a-z0-9-]{0,63}){0,7}$/;

export const WORKSPACE_AREAS = [
  'logs',
  'users',
  'databases',
  'schemas',
  'apps',
  'releases',
  'functions',
  'interfaces',
  'workflows',
] as const;
export type WorkspaceArea = (typeof WORKSPACE_AREAS)[number];

export type ResourceKind =
  'workspace' | 'workspace-area' | 'db' | 'table' | 'function' | 'interface';

export type ParsedResource =
  | { kind: 'workspace' }
  | { kind: 'workspace-area'; area: WorkspaceArea }
  | { kind: 'db'; alias: string }
  | { kind: 'table'; alias: string; tableId: string }
  | { kind: 'function'; functionId: string }
  | { kind: 'interface'; interfaceId: string };

export type ResourcePattern =
  { kind: 'exact'; resource: ParsedResource; id: string } | { kind: 'wildcard'; prefix: string };

const EXACT_PATTERNS: ReadonlyArray<{
  re: RegExp;
  parse: (m: RegExpExecArray) => ParsedResource | null;
}> = [
  {
    re: /^workspace$/,
    parse: () => ({ kind: 'workspace' }),
  },
  {
    re: /^workspace\/(logs|users|databases|schemas|apps|releases|functions|interfaces|workflows)$/,
    parse: (m) => {
      const area = WORKSPACE_AREAS.find((a) => a === m[1]);
      return area === undefined ? null : { kind: 'workspace-area', area };
    },
  },
  {
    re: /^db\/([a-z][a-z0-9_-]{0,47})$/,
    parse: (m) => {
      const alias = m[1]!;
      if (!SEGMENT.test(alias)) return null;
      return { kind: 'db', alias };
    },
  },
  {
    re: /^db\/([a-z][a-z0-9_-]{0,47})\/table\/([a-z][a-z0-9_-]{0,47})$/,
    parse: (m) => {
      const alias = m[1]!;
      const tableId = m[2]!;
      if (!SEGMENT.test(alias) || !SEGMENT.test(tableId)) return null;
      return { kind: 'table', alias, tableId };
    },
  },
  {
    re: /^function\/([a-z][a-z0-9-]{0,63}(?:\.[a-z][a-z0-9-]{0,63}){0,7})$/,
    parse: (m) => {
      const functionId = m[1]!;
      if (!SLUG.test(functionId)) return null;
      return { kind: 'function', functionId };
    },
  },
  {
    re: /^interface\/([a-z][a-z0-9-]{0,63}(?:\.[a-z][a-z0-9-]{0,63}){0,7})$/,
    parse: (m) => {
      const interfaceId = m[1]!;
      if (!SLUG.test(interfaceId)) return null;
      return { kind: 'interface', interfaceId };
    },
  },
];

/** Parse an exact resource ID. Returns null on malformed input. */
export function parseResourceId(id: string): ParsedResource | null {
  if (id.length === 0 || id.length > 256 || id.includes('*')) return null;
  for (const p of EXACT_PATTERNS) {
    const m = p.re.exec(id);
    if (m) return p.parse(m);
  }
  return null;
}

/** Build a stable resource ID string from a parsed form. */
export function buildResourceId(resource: ParsedResource): string {
  switch (resource.kind) {
    case 'workspace':
      return 'workspace';
    case 'workspace-area':
      return `workspace/${resource.area}`;
    case 'db':
      return `db/${resource.alias}`;
    case 'table':
      return `db/${resource.alias}/table/${resource.tableId}`;
    case 'function':
      return `function/${resource.functionId}`;
    case 'interface':
      return `interface/${resource.interfaceId}`;
  }
}

const TOP_LEVEL_WILDCARDS = new Set(['workspace', 'db', 'function', 'interface']);

/**
 * Parse a grant resource pattern (exact ID or trailing `/*` only).
 * Mid-string wildcards and multiple `*` are rejected.
 */
export function parseResourcePattern(pattern: string): ResourcePattern | null {
  if (pattern.length === 0 || pattern.length > 258) return null;
  if (pattern.includes('*') && !pattern.endsWith('/*')) return null;
  if ((pattern.match(/\*/g) ?? []).length > 1) return null;

  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -2);
    if (prefix.length === 0) return null;
    if (TOP_LEVEL_WILDCARDS.has(prefix)) {
      return { kind: 'wildcard', prefix };
    }
    const exact = parseResourceId(prefix);
    if (!exact) return null;
    return { kind: 'wildcard', prefix };
  }

  const exact = parseResourceId(pattern);
  if (!exact) return null;
  return { kind: 'exact', resource: exact, id: pattern };
}

/**
 * Segment-boundary wildcard match.
 * `db/a/*` matches `db/a` and `db/a/...` but not `db/ab/...`.
 */
export function resourceMatches(pattern: string, resource: string): boolean {
  const parsedPattern = parseResourcePattern(pattern);
  const parsedResource = parseResourceId(resource);
  if (!parsedPattern || !parsedResource) return false;

  if (parsedPattern.kind === 'exact') {
    return parsedPattern.id === resource;
  }

  const { prefix } = parsedPattern;
  return resource === prefix || resource.startsWith(`${prefix}/`);
}

export const resourceIdSchema = z.string().superRefine((id, ctx) => {
  if (!parseResourceId(id)) {
    ctx.addIssue({ code: 'custom', message: `invalid resource id "${id}"` });
  }
});

export const resourcePatternSchema = z.string().superRefine((id, ctx) => {
  if (!parseResourcePattern(id)) {
    ctx.addIssue({ code: 'custom', message: `invalid resource pattern "${id}"` });
  }
});
