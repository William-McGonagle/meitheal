import { PlatformError } from '@meitheal/contracts';
import type { Query } from './ast.js';
import type { AggregateExpr } from './aggregate.js';
import type { Filter } from './filter.js';
import { resolveCaseMode } from './filter.js';
import type { Include } from './include.js';
import type { TableId } from './ids.js';
import type { OrderByItem } from './ordering.js';
import { getField, type SchemaView } from './schema-view.js';

/**
 * Per-feature portability status for a SQL dialect.
 *
 * - `identical`   — native behaviour already matches the platform contract.
 * - `normalized`  — platform guarantees identical results via explicit SQL/normalization
 *                   (e.g. always emit NULLS FIRST/LAST).
 * - `unsupported` — must be rejected with CAPABILITY_UNAVAILABLE; never silently diverge.
 */
export type SemanticStatus = 'identical' | 'normalized' | 'unsupported';

export const DIALECT_FEATURES = [
  'textCollation',
  'caseSensitiveComparison',
  'caseInsensitiveAscii',
  'caseInsensitiveUnicode',
  'nullOrdering',
  'nullComparison3VL',
  'integerRange',
  'bigintRange',
  'decimalExactArithmetic',
  'timestampPrecision',
  'timestampTimezone',
  'booleanRepresentation',
  'aggregateEmptySet',
  'aggregateNullSkip',
  'likeEscaping',
  'jsonComparison',
  'jsonOrdering',
  'floatAggregates',
  'avgInteger',
  'sumBigintOverflow',
] as const;

export type DialectFeature = (typeof DIALECT_FEATURES)[number];

export type DialectId = 'sqlite' | 'postgres';

export interface DialectSemantics {
  readonly dialect: DialectId;
  readonly features: Readonly<Record<DialectFeature, SemanticStatus>>;
}

/**
 * Semantic decision table (spec 03.04). Exported as data so docs/tests can assert it.
 *
 * | Feature | Decision | SQLite | Postgres |
 * |---|---|---|---|
 * | textCollation | Binary/code-unit order; no locale collations. | normalized | normalized |
 * | caseSensitiveComparison | Default string compare is case-sensitive. | identical | identical |
 * | caseInsensitiveAscii | caseSensitive:false → ASCII A–Z fold only. | normalized | normalized |
 * | caseInsensitiveUnicode | Unicode/locale CI matching. | unsupported | unsupported |
 * | nullOrdering | Explicit nulls: ASC→FIRST, DESC→LAST. | normalized | normalized |
 * | nullComparison3VL | SQL 3VL; use isNull/isNotNull. | identical | identical |
 * | integerRange | Safe JS integer wire type. | identical | identical |
 * | bigintRange | Signed int64 decimal-string wire. | identical | identical |
 * | decimalExactArithmetic | Exact decimal strings; never float. | normalized | identical |
 * | timestampPrecision | UTC RFC3339 with milliseconds. | normalized | normalized |
 * | timestampTimezone | UTC instants only. | normalized | normalized |
 * | booleanRepresentation | Distinct boolean wire type. | normalized | identical |
 * | aggregateEmptySet | count→0; sum/min/max/avg→null. | identical | identical |
 * | aggregateNullSkip | NULLs skipped in aggregates. | identical | identical |
 * | likeEscaping | LIKE with explicit ESCAPE. | normalized | normalized |
 * | jsonComparison | Comparison on json fields. | unsupported | unsupported |
 * | jsonOrdering | ORDER BY json fields. | unsupported | unsupported |
 * | floatAggregates | Floating-point aggregates. | unsupported | unsupported |
 * | avgInteger | avg(integer\|bigint). | unsupported | unsupported |
 * | sumBigintOverflow | Exact arithmetic; overflow errors. | normalized | identical |
 */
export const SEMANTIC_DECISIONS: readonly {
  feature: DialectFeature;
  decision: string;
  sqlite: SemanticStatus;
  postgres: SemanticStatus;
}[] = [
  {
    feature: 'textCollation',
    decision:
      'Binary/code-unit order for ORDER BY and comparisons; no locale-aware collations in v1.',
    sqlite: 'normalized',
    postgres: 'normalized',
  },
  {
    feature: 'caseSensitiveComparison',
    decision: 'Default string equality and ordering are case-sensitive (exact code units).',
    sqlite: 'identical',
    postgres: 'identical',
  },
  {
    feature: 'caseInsensitiveAscii',
    decision:
      'caseSensitive:false on startsWith/contains uses ASCII-only A–Z↔a–z folding; other code points compared exactly.',
    sqlite: 'normalized',
    postgres: 'normalized',
  },
  {
    feature: 'caseInsensitiveUnicode',
    decision:
      'Unicode case folding / locale-aware case-insensitive matching is unsupported (dialects diverge). There is no AST encoding for Unicode CI — only ASCII-insensitive via caseSensitive:false.',
    sqlite: 'unsupported',
    postgres: 'unsupported',
  },
  {
    feature: 'nullOrdering',
    decision:
      'Every ORDER BY has explicit nulls after normalize: ASC→NULLS FIRST, DESC→NULLS LAST. No dialect default.',
    sqlite: 'normalized',
    postgres: 'normalized',
  },
  {
    feature: 'nullComparison3VL',
    decision:
      'Comparisons use SQL 3-valued logic. Test NULL with isNull/isNotNull; eq/ne with null literal is a validation error.',
    sqlite: 'identical',
    postgres: 'identical',
  },
  {
    feature: 'integerRange',
    decision: 'integer wire type is a safe ECMAScript integer.',
    sqlite: 'identical',
    postgres: 'identical',
  },
  {
    feature: 'bigintRange',
    decision: 'bigint is signed 64-bit via canonical decimal string encoding.',
    sqlite: 'identical',
    postgres: 'identical',
  },
  {
    feature: 'decimalExactArithmetic',
    decision: 'Decimals are exact strings; never IEEE-754 float storage for money.',
    sqlite: 'normalized',
    postgres: 'identical',
  },
  {
    feature: 'timestampPrecision',
    decision: 'Timestamps are UTC RFC 3339 with millisecond precision.',
    sqlite: 'normalized',
    postgres: 'normalized',
  },
  {
    feature: 'timestampTimezone',
    decision: 'All timestamps are UTC instants; no session-timezone shifting.',
    sqlite: 'normalized',
    postgres: 'normalized',
  },
  {
    feature: 'booleanRepresentation',
    decision: 'Apps see boolean wire values; storage may use INTEGER 0/1 (SQLite) transparently.',
    sqlite: 'normalized',
    postgres: 'identical',
  },
  {
    feature: 'aggregateEmptySet',
    decision: 'Empty input: count → 0; sum/min/max/avg → null.',
    sqlite: 'identical',
    postgres: 'identical',
  },
  {
    feature: 'aggregateNullSkip',
    decision: 'Aggregate functions skip NULL inputs (except COUNT(*)).',
    sqlite: 'identical',
    postgres: 'identical',
  },
  {
    feature: 'likeEscaping',
    decision:
      'startsWith/contains compile to LIKE with an explicit ESCAPE clause; metacharacters in the needle are escaped.',
    sqlite: 'normalized',
    postgres: 'normalized',
  },
  {
    feature: 'jsonComparison',
    decision:
      'Comparison operators on json fields are unsupported (reject, do not invent semantics).',
    sqlite: 'unsupported',
    postgres: 'unsupported',
  },
  {
    feature: 'jsonOrdering',
    decision: 'ORDER BY on json fields is unsupported.',
    sqlite: 'unsupported',
    postgres: 'unsupported',
  },
  {
    feature: 'floatAggregates',
    decision:
      'Floating-point aggregates are unsupported; use decimal. No AST path produces floats.',
    sqlite: 'unsupported',
    postgres: 'unsupported',
  },
  {
    feature: 'avgInteger',
    decision: 'avg(integer|bigint) is unsupported; avg is defined only for decimal fields.',
    sqlite: 'unsupported',
    postgres: 'unsupported',
  },
  {
    feature: 'sumBigintOverflow',
    decision: 'sum(bigint) uses exact arithmetic; overflow errors rather than wrapping.',
    sqlite: 'normalized',
    postgres: 'identical',
  },
] as const;

function featuresFromDecisions(dialect: DialectId): Record<DialectFeature, SemanticStatus> {
  const out = {} as Record<DialectFeature, SemanticStatus>;
  for (const row of SEMANTIC_DECISIONS) {
    out[row.feature] = dialect === 'sqlite' ? row.sqlite : row.postgres;
  }
  return out;
}

export const SQLITE_SEMANTICS: DialectSemantics = {
  dialect: 'sqlite',
  features: featuresFromDecisions('sqlite'),
};

export const POSTGRES_SEMANTICS: DialectSemantics = {
  dialect: 'postgres',
  features: featuresFromDecisions('postgres'),
};

export type AssertQuerySupportedOptions = {
  /** Optional schema view enables json-field / avg-integer detection. */
  schemaView?: SchemaView | undefined;
};

function reject(feature: string, reason: string): never {
  throw new PlatformError(
    'CAPABILITY_UNAVAILABLE',
    `Query feature "${feature}" is unavailable: ${reason}`,
    { details: { capability: feature } },
  );
}

/**
 * Assert a single dialect feature is not `unsupported`.
 * Useful for compilers checking optional clauses.
 */
export function assertFeatureSupported(
  semantics: DialectSemantics,
  feature: DialectFeature,
  reason?: string,
): void {
  if (semantics.features[feature] === 'unsupported') {
    reject(feature, reason ?? `feature ${feature}`);
  }
}

function checkFilter(
  filter: Filter,
  table: TableId | undefined,
  semantics: DialectSemantics,
  schemaView: SchemaView | undefined,
): void {
  switch (filter.op) {
    case 'and':
    case 'or':
      for (const a of filter.args) checkFilter(a, table, semantics, schemaView);
      return;
    case 'not':
      checkFilter(filter.arg, table, semantics, schemaView);
      return;
    case 'startsWith':
    case 'contains':
      if (resolveCaseMode(filter.caseSensitive) === 'ascii-insensitive') {
        assertFeatureSupported(
          semantics,
          'caseInsensitiveAscii',
          'ASCII case-insensitive text match',
        );
      }
      return;
    case 'eq':
    case 'ne':
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte':
    case 'in': {
      if (table && schemaView) {
        const fv = getField(schemaView, table, filter.field);
        if (fv?.wireType === 'json') {
          assertFeatureSupported(semantics, 'jsonComparison', 'comparison on json fields');
        }
      }
      return;
    }
    default:
      return;
  }
}

function checkOrder(
  orderBy: readonly OrderByItem[] | undefined,
  table: TableId | undefined,
  semantics: DialectSemantics,
  schemaView: SchemaView | undefined,
): void {
  if (!orderBy) return;
  for (const o of orderBy) {
    if (table && schemaView) {
      const fv = getField(schemaView, table, o.field);
      if (fv?.wireType === 'json') {
        assertFeatureSupported(semantics, 'jsonOrdering', 'ordering on json fields');
      }
    }
  }
}

function checkAggregates(
  aggregates: readonly AggregateExpr[],
  table: TableId,
  semantics: DialectSemantics,
  schemaView: SchemaView | undefined,
): void {
  for (const agg of aggregates) {
    if (agg.fn === 'avg' && schemaView) {
      const fv = getField(schemaView, table, agg.field);
      if (fv && (fv.wireType === 'integer' || fv.wireType === 'bigint')) {
        assertFeatureSupported(
          semantics,
          'avgInteger',
          `avg of ${fv.wireType} is unsupported; use decimal`,
        );
      }
    }
    if (agg.fn === 'sum' && schemaView) {
      const fv = getField(schemaView, table, agg.field);
      if (fv?.wireType === 'bigint') {
        assertFeatureSupported(
          semantics,
          'sumBigintOverflow',
          'bigint sum overflow handling unavailable',
        );
      }
    }
  }
}

function checkIncludes(
  includes: readonly Include[] | undefined,
  semantics: DialectSemantics,
  schemaView: SchemaView | undefined,
): void {
  if (!includes) return;
  for (const inc of includes) {
    if (inc.filter) checkFilter(inc.filter, undefined, semantics, schemaView);
    checkOrder(inc.orderBy, undefined, semantics, schemaView);
    checkIncludes(inc.include, semantics, schemaView);
  }
}

/**
 * Reject query features that the dialect cannot execute with platform-identical
 * semantics. Throws PlatformError CAPABILITY_UNAVAILABLE — never returns success
 * for unsupported operators/types that would silently diverge.
 *
 * Note: `caseInsensitiveUnicode` and `floatAggregates` have no AST encoding path
 * (CI text match is ASCII-only by definition; aggregates never produce floats).
 * They remain in the decision table as unsupported capabilities for documentation
 * and compiler checks via `assertFeatureSupported`.
 */
export function assertQuerySupported(
  query: Query,
  dialectSemantics: DialectSemantics,
  options: AssertQuerySupportedOptions = {},
): void {
  const schemaView = options.schemaView;

  switch (query.op) {
    case 'findById':
      checkIncludes(query.include, dialectSemantics, schemaView);
      return;
    case 'findMany':
      if (query.filter) checkFilter(query.filter, query.table, dialectSemantics, schemaView);
      checkOrder(query.orderBy, query.table, dialectSemantics, schemaView);
      checkIncludes(query.include, dialectSemantics, schemaView);
      return;
    case 'count':
      if (query.filter) checkFilter(query.filter, query.table, dialectSemantics, schemaView);
      return;
    case 'aggregate':
      if (query.filter) checkFilter(query.filter, query.table, dialectSemantics, schemaView);
      checkAggregates(query.aggregates, query.table, dialectSemantics, schemaView);
      return;
    case 'create':
    case 'update':
    case 'delete':
    case 'batch':
    case 'resolveRefs':
      return;
  }
}
