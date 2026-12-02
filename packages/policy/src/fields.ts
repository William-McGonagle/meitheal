import type { Decision } from './request.js';
import type { FieldSet } from './grant.js';

export type AuthorizeFieldsMode = 'reject' | 'project';

export type AuthorizeFieldsResult =
  | { ok: true; fields: string[]; mode: AuthorizeFieldsMode }
  | { ok: false; denied: string[]; mode: AuthorizeFieldsMode; reason: string };

/**
 * Apply a decision's field allow-list to a requested field set.
 *
 * - `reject`: if any requested field is unauthorized, fail with the denied list
 * - `project`: strip unauthorized fields; fail only when the result is empty
 *   (or when the decision itself denied)
 *
 * Ordering of returned fields follows the request order (stable).
 */
export function authorizeFields(
  decision: Decision,
  requestedFields: readonly string[],
  mode: AuthorizeFieldsMode,
): AuthorizeFieldsResult {
  if (!decision.allow) {
    return {
      ok: false,
      denied: [...requestedFields],
      mode,
      reason: 'decision denied',
    };
  }

  if (decision.fields === 'all') {
    return { ok: true, fields: [...requestedFields], mode };
  }

  const allowed = new Set(decision.fields);
  const authorized: string[] = [];
  const denied: string[] = [];
  for (const f of requestedFields) {
    if (allowed.has(f)) authorized.push(f);
    else denied.push(f);
  }

  if (mode === 'reject') {
    if (denied.length > 0) {
      return { ok: false, denied, mode, reason: 'unauthorized fields' };
    }
    return { ok: true, fields: authorized, mode };
  }

  // project
  if (authorized.length === 0) {
    return {
      ok: false,
      denied: denied.length > 0 ? denied : [...requestedFields],
      mode,
      reason: 'no authorized fields remain after projection',
    };
  }
  return { ok: true, fields: authorized, mode };
}

/** Union field sets within a subject (null/'all' absorbs). */
export function unionFieldSets(a: FieldSet, b: FieldSet): FieldSet {
  if (a === 'all' || b === 'all') return 'all';
  const set = new Set<string>([...a, ...b]);
  return [...set].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
}

/**
 * Intersect field sets across principals.
 * Returns an empty array when the intersection is empty (caller should deny).
 */
export function intersectFieldSets(a: FieldSet, b: FieldSet): FieldSet {
  if (a === 'all') return b === 'all' ? 'all' : [...b];
  if (b === 'all') return [...a];
  const bs = new Set(b);
  return [...a].filter((f) => bs.has(f)).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
}

export function isEmptyFieldSet(fields: FieldSet): boolean {
  return fields !== 'all' && fields.length === 0;
}
