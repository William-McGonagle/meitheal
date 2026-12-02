/** Dialect-neutral bounded query AST, validation and semantics metadata. */

export {
  MAX_AST_DEPTH,
  MAX_AST_NODES,
  MAX_IN_LIST_SIZE,
  MAX_SELECTED_FIELDS,
  MAX_ORDERINGS,
  MAX_AGGREGATES,
  MAX_BATCH_SIZE,
  MAX_INCLUDE_DEPTH,
  MAX_INCLUDES_PER_LEVEL,
  MAX_INCLUDE_ROWS_PER_PARENT,
  MAX_INCLUDE_TOTAL_ROWS,
  MAX_RESOLVE_REFS_KEYS,
  MAX_TEXT_LITERAL_LENGTH,
  MAX_JSON_LITERAL_NODES,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  MAX_CURSOR_LENGTH,
  CURSOR_VERSION,
  MAX_STABLE_ID_LENGTH,
  MAX_DATA_FIELDS,
} from './limits.js';

export {
  STABLE_ID_PATTERN,
  tableIdSchema,
  fieldIdSchema,
  referenceIdSchema,
  aggregateAliasSchema,
  type TableId,
  type FieldId,
  type ReferenceId,
  type AggregateAlias,
} from './ids.js';

export {
  WIRE_TYPES,
  FIELD_WIRE_TYPES,
  wireLiteralSchema,
  COMPARABLE_WIRE_TYPES,
  ORDERABLE_WIRE_TYPES,
  SUMMABLE_WIRE_TYPES,
  AVG_WIRE_TYPES,
  literalWireType,
  literalMatchesFieldType,
  type WireType,
  type FieldWireType,
  type WireLiteral,
} from './literals.js';

export {
  filterSchema,
  measureFilterDepth,
  countFilterNodes,
  combineFilters,
  resolveCaseMode,
  type Filter,
  type CaseSensitivityMode,
} from './filter.js';

export {
  NULLS_ORDER,
  SORT_DIRECTION,
  orderByItemSchema,
  orderByListSchema,
  defaultNullsForDirection,
  normalizeOrdering,
  type NullsOrder,
  type SortDirection,
  type OrderByItem,
  type NormalizedOrderByItem,
} from './ordering.js';

export {
  AGGREGATE_FNS,
  aggregateExprSchema,
  aggregateListSchema,
  type AggregateFn,
  type AggregateExpr,
} from './aggregate.js';

export {
  measureIncludeDepth,
  countIncludeNodes,
  includeListSchema,
  type Include,
} from './include.js';

export {
  querySchema,
  revisionSchema,
  outboxAttachSchema,
  type Revision,
  type OutboxAttach,
  type FindByIdQuery,
  type FindManyQuery,
  type CreateQuery,
  type UpdateQuery,
  type DeleteQuery,
  type CountQuery,
  type AggregateQuery,
  type BatchItem,
  type BatchQuery,
  type ResolveRefsQuery,
  type Query,
} from './ast.js';

export {
  encodeCursor,
  decodeCursor,
  digestFilter,
  digestOrdering,
  type CursorKeyValue,
  type CursorPayloadBody,
  type CursorPayload,
  type EncodeCursorInput,
  type CursorBinding,
} from './cursor.js';

export { queryDigest } from './digest.js';

export {
  normalizeQuery,
  type NormalizedFindMany,
  type NormalizedQuery,
  type NormalizeOptions,
} from './normalize.js';

export {
  validateQuery,
  assertValidQuery,
  type QueryDiagnostic,
  type ValidateQueryResult,
  type ValidateQueryOptions,
} from './validate.js';

export {
  collectFieldRefs,
  collectRootFieldRefs,
  collectIncludeFieldAuth,
  type IncludeFieldAuth,
} from './collect.js';

export {
  type FieldView,
  type TableView,
  type SchemaView,
  type ReferenceView,
  getTable,
  getField,
  primaryKeyFields,
} from './schema-view.js';

export {
  resolveRelationship,
  planIncludes,
  rejectFederatedFilter,
  stripIncludes,
  type RelationshipDirection,
  type ResolvedRelationship,
  type PlannedInclude,
} from './relationships.js';

export { q, f, lit } from './builders.js';

export {
  DIALECT_FEATURES,
  SEMANTIC_DECISIONS,
  SQLITE_SEMANTICS,
  POSTGRES_SEMANTICS,
  assertQuerySupported,
  assertFeatureSupported,
  type SemanticStatus,
  type DialectFeature,
  type DialectId,
  type DialectSemantics,
  type AssertQuerySupportedOptions,
} from './semantics.js';
