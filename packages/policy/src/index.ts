/**
 * `@meitheal/policy` — portable default-deny policy primitives.
 *
 * Identity is derived at the trusted boundary ({@link TrustedCaller}); access
 * requests never carry authoritative identity. Unsupported / malformed inputs
 * fail closed and never widen access.
 */

export {
  OPERATIONS,
  operationSchema,
  operationsSchema,
  normalizeOperations,
  unionOperations,
  intersectOperations,
  type Operation,
} from './operations.js';

export {
  parseResourceId,
  buildResourceId,
  parseResourcePattern,
  resourceMatches,
  resourceIdSchema,
  resourcePatternSchema,
  WORKSPACE_AREAS,
  type WorkspaceArea,
  type ParsedResource,
  type ResourceKind,
  type ResourcePattern,
} from './resource.js';

export {
  MAX_PREDICATE_DEPTH,
  MAX_PREDICATE_NODES,
  MAX_IN_VALUES,
  MAX_FIELD_ID_LENGTH,
  fieldIdSchema,
  contextRefSchema,
  predicateLiteralSchema,
  predicateValueSchema,
  rowPredicateSchema,
  nullableRowPredicateSchema,
  evaluateRowPredicate,
  orPredicates,
  andPredicates,
  type FieldId,
  type ContextRef,
  type ContextRefName,
  type PredicateLiteral,
  type PredicateValue,
  type RowPredicate,
  type PredicateContext,
} from './predicate.js';

export {
  SUBJECT_KINDS,
  grantSubjectSchema,
  grantFieldsSchema,
  grantSchema,
  isGrantLive,
  parseGrants,
  type SubjectKind,
  type GrantSubject,
  type Grant,
  type FieldSet,
  type ParsedGrantBatch,
  type GrantDiagnostic,
  type GrantEffect,
} from './grant.js';

export {
  TRUSTED_CALLER,
  createTrustedCaller,
  isTrustedCaller,
  trustedCallerFromScope,
  type TrustedCaller,
  type TrustedCallerInput,
  type TrustedCallerFromScopeOptions,
} from './trusted-caller.js';

export {
  accessRequestSchema,
  decisionSchema,
  type AccessRequest,
  type Decision,
} from './request.js';

export {
  authorizeFields,
  unionFieldSets,
  intersectFieldSets,
  isEmptyFieldSet,
  type AuthorizeFieldsMode,
  type AuthorizeFieldsResult,
} from './fields.js';

export {
  evaluate,
  effectivePermission,
  collectSubjectPermission,
  collectUserPermission,
  unionPermissionSets,
  intersectPermissionSets,
  predicateContextFor,
  type PermissionSet,
  type EvaluateInput,
} from './evaluate.js';
