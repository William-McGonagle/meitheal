import { wireTimestampSchema } from '@meitheal/contracts';
import {
  isGrantLive,
  parseGrants,
  type FieldSet,
  type Grant,
  type GrantDiagnostic,
} from './grant.js';
import { intersectFieldSets, isEmptyFieldSet, unionFieldSets } from './fields.js';
import {
  intersectOperations,
  normalizeOperations,
  unionOperations,
  type Operation,
} from './operations.js';
import {
  andPredicates,
  orPredicates,
  type PredicateContext,
  type RowPredicate,
} from './predicate.js';
import { accessRequestSchema, type AccessRequest, type Decision } from './request.js';
import { resourceMatches } from './resource.js';
import { isTrustedCaller, type TrustedCaller } from './trusted-caller.js';

export interface PermissionSet {
  readonly operations: readonly Operation[];
  readonly fields: FieldSet;
  /** null = all rows */
  readonly rowFilter: RowPredicate | null;
  readonly matchedGrantIds: readonly string[];
}

export interface EvaluateInput {
  /**
   * Caller identity from the trusted boundary only.
   * Must be a {@link TrustedCaller} (branded); plain objects are rejected.
   */
  readonly caller: TrustedCaller;
  /** Access request — must not carry identity fields. */
  readonly request: AccessRequest | unknown;
  /** Raw grants (unknown entries fail closed). */
  readonly grants: readonly unknown[];
  /** Evaluation instant (UTC wire timestamp). */
  readonly now: string;
}

function emptyPermission(): PermissionSet {
  return {
    operations: [],
    fields: [],
    rowFilter: null,
    matchedGrantIds: [],
  };
}

function sortUnique(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function sortReasons(reasons: readonly string[]): string[] {
  return [...reasons].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Collect grants for one subject against a resource (any operation).
 *
 * Within a subject, multiple matching grants for the same resource UNION:
 * - operations ∪
 * - fields ∪ (`null` fields = all)
 * - row predicates ∨ (`null` predicate = all rows)
 *
 * The caller then checks whether the requested operation is in the unioned set.
 */
export function collectSubjectPermission(
  grants: readonly Grant[],
  subjectKind: Grant['subject']['kind'],
  subjectId: string,
  resource: string,
  now: string,
): PermissionSet {
  let ops: Operation[] = [];
  let fields: FieldSet | undefined;
  let rowFilter: RowPredicate | null | undefined;
  const matched: string[] = [];

  for (const g of grants) {
    if (g.subject.kind !== subjectKind || g.subject.id !== subjectId) continue;
    if (!isGrantLive(g, now)) continue;
    if (!resourceMatches(g.resource, resource)) continue;

    matched.push(g.id);
    ops = unionOperations(ops, g.operations);
    const gFields: FieldSet = g.fields === null ? 'all' : g.fields;
    fields = fields === undefined ? gFields : unionFieldSets(fields, gFields);
    const gPred = g.rowPredicate;
    rowFilter = rowFilter === undefined ? gPred : orPredicates(rowFilter, gPred);
  }

  if (matched.length === 0) return emptyPermission();

  return {
    operations: normalizeOperations(ops),
    fields: fields ?? [],
    rowFilter: rowFilter === undefined ? null : rowFilter,
    matchedGrantIds: sortUnique(matched),
  };
}

/**
 * User principal = union of direct user grants and each role-name grant.
 * Role grants use subject kind `role` with `subject.id` equal to the role name.
 */
export function collectUserPermission(
  grants: readonly Grant[],
  userId: string,
  roleNames: readonly string[],
  resource: string,
  now: string,
): PermissionSet {
  let set = collectSubjectPermission(grants, 'user', userId, resource, now);
  for (const role of roleNames) {
    const roleSet = collectSubjectPermission(grants, 'role', role, resource, now);
    set = unionPermissionSets(set, roleSet);
  }
  return set;
}

/** Union two permission sets (same-principal composition). */
export function unionPermissionSets(a: PermissionSet, b: PermissionSet): PermissionSet {
  if (a.matchedGrantIds.length === 0) return b;
  if (b.matchedGrantIds.length === 0) return a;
  return {
    operations: unionOperations(a.operations, b.operations),
    fields: unionFieldSets(a.fields, b.fields),
    rowFilter: orPredicates(a.rowFilter, b.rowFilter),
    matchedGrantIds: sortUnique([...a.matchedGrantIds, ...b.matchedGrantIds]),
  };
}

/**
 * Intersect two permission sets (delegated composition).
 * Empty operation intersection ⇒ no authorization.
 * Empty field intersection leaves `fields: []` (caller must deny) while
 * preserving matched grant ids for diagnostics.
 * Row filters are AND-ed; unrestricted (null) drops out of the AND.
 */
export function intersectPermissionSets(a: PermissionSet, b: PermissionSet): PermissionSet {
  if (a.matchedGrantIds.length === 0 || b.matchedGrantIds.length === 0) {
    return emptyPermission();
  }
  const operations = intersectOperations(a.operations, b.operations);
  const fields = intersectFieldSets(a.fields, b.fields);
  const matchedGrantIds = sortUnique([...a.matchedGrantIds, ...b.matchedGrantIds]);
  if (operations.length === 0) {
    return {
      operations: [],
      fields: isEmptyFieldSet(fields) ? [] : fields,
      rowFilter: null,
      matchedGrantIds,
    };
  }
  if (isEmptyFieldSet(fields)) {
    return {
      operations,
      fields: [],
      rowFilter: null,
      matchedGrantIds,
    };
  }
  return {
    operations,
    fields,
    rowFilter: andPredicates(a.rowFilter, b.rowFilter),
    matchedGrantIds,
  };
}

function predicateContextFromCaller(caller: TrustedCaller): PredicateContext {
  return {
    ...(caller.userId !== undefined ? { userId: caller.userId } : {}),
    ...(caller.installationId !== undefined ? { installationId: caller.installationId } : {}),
    ...(caller.serviceId !== undefined ? { serviceId: caller.serviceId } : {}),
  };
}

function deny(
  reasons: string[],
  diagnostics: GrantDiagnostic[],
  matchedGrantIds: readonly string[] = [],
): Decision {
  const decision: Decision = {
    allow: false,
    fields: [],
    rowFilter: null,
    reasons: sortReasons(reasons),
    matchedGrantIds: sortUnique(matchedGrantIds),
  };
  if (diagnostics.length > 0) {
    decision.diagnostics = diagnostics.map((d) => {
      const item: { grantId?: string; message: string } = { message: d.message };
      if (d.grantId !== undefined) item.grantId = d.grantId;
      return item;
    });
  }
  return decision;
}

function allowDecision(
  set: PermissionSet,
  operation: Operation,
  diagnostics: GrantDiagnostic[],
  reasons: string[],
): Decision {
  if (!set.operations.includes(operation) || isEmptyFieldSet(set.fields)) {
    return deny(
      [...reasons, 'effective permission set does not authorize operation or fields'],
      diagnostics,
      set.matchedGrantIds,
    );
  }
  const fields: Decision['fields'] = set.fields === 'all' ? 'all' : [...set.fields];
  const decision: Decision = {
    allow: true,
    fields,
    rowFilter: set.rowFilter,
    reasons: sortReasons(reasons),
    matchedGrantIds: sortUnique(set.matchedGrantIds),
  };
  if (diagnostics.length > 0) {
    decision.diagnostics = diagnostics.map((d) => {
      const item: { grantId?: string; message: string } = { message: d.message };
      if (d.grantId !== undefined) item.grantId = d.grantId;
      return item;
    });
  }
  return decision;
}

/**
 * Compute the effective permission set for a trusted caller against a resource.
 *
 * Principal composition:
 * 1. Build the *user side* if `userId` is present (user ∪ roles).
 * 2. Build each *delegate side* (installation, service) present.
 * 3. If both a user side and one or more delegate sides exist → INTERSECT all.
 * 4. If only delegates (no user) → INTERSECT the delegates (or single).
 * 5. If only user → user side alone.
 */
export function effectivePermission(
  caller: TrustedCaller,
  grants: readonly Grant[],
  resource: string,
  now: string,
): PermissionSet {
  const sides: PermissionSet[] = [];

  if (caller.userId !== undefined) {
    sides.push(collectUserPermission(grants, caller.userId, caller.roleNames, resource, now));
  }
  if (caller.installationId !== undefined) {
    sides.push(
      collectSubjectPermission(grants, 'installation', caller.installationId, resource, now),
    );
  }
  if (caller.serviceId !== undefined) {
    sides.push(collectSubjectPermission(grants, 'service', caller.serviceId, resource, now));
  }

  if (sides.length === 0) return emptyPermission();

  let result = sides[0]!;
  for (let i = 1; i < sides.length; i++) {
    result = intersectPermissionSets(result, sides[i]!);
  }
  return result;
}

/**
 * Default-deny policy evaluation.
 *
 * - Identity must be a branded {@link TrustedCaller}; untrusted objects are denied.
 * - Access request is strictly parsed (identity keys rejected).
 * - Malformed grants are ignored and reported in `diagnostics`.
 * - No matching live grant ⇒ deny.
 */
export function evaluate(input: EvaluateInput): Decision {
  const diagnostics: GrantDiagnostic[] = [];

  if (!isTrustedCaller(input.caller)) {
    return deny(['caller is not a TrustedCaller from the trusted boundary'], []);
  }

  const nowResult = wireTimestampSchema.safeParse(input.now);
  if (!nowResult.success) {
    return deny(['invalid evaluation timestamp'], []);
  }
  const now = nowResult.data;

  const reqResult = accessRequestSchema.safeParse(input.request);
  if (!reqResult.success) {
    return deny(
      [`invalid access request: ${reqResult.error.issues.map((i) => i.message).join('; ')}`],
      [],
    );
  }
  const request = reqResult.data;

  const parsed = parseGrants(input.grants);
  diagnostics.push(...parsed.diagnostics);

  const set = effectivePermission(input.caller, parsed.live, request.resource, now);

  if (set.matchedGrantIds.length === 0 || !set.operations.includes(request.operation)) {
    return deny(
      ['default deny: no live matching grant authorizes this operation'],
      diagnostics,
      set.matchedGrantIds,
    );
  }

  if (isEmptyFieldSet(set.fields)) {
    return deny(['default deny: field intersection is empty'], diagnostics, set.matchedGrantIds);
  }

  const reasons = [`authorized via ${set.matchedGrantIds.length} grant(s)`];
  return allowDecision(set, request.operation, diagnostics, reasons);
}

/** Expose predicate context helper for callers that evaluate rows after decide. */
export function predicateContextFor(caller: TrustedCaller): PredicateContext {
  return predicateContextFromCaller(caller);
}
