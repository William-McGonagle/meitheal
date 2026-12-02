/**
 * `@meitheal/compatibility` — portable schema-version adapter IR.
 *
 * An old client written against schema version A (the **consumer contract**)
 * keeps working when data lives under schema version B (the **physical
 * contract**) via a declarative, bounded, deterministic adapter. Adapters are
 * never arbitrary code.
 *
 * ## Design decisions
 *
 * ### Lossless casts
 * See `LOSSLESS` table in module docs / `casts.ts`: integer→bigint,
 * integer→decimal(p,s) with digit room, decimal widen, uuid→text, enum→text,
 * date→timestamp. Lossy conversions are rejected from auto-derivation.
 *
 * ### Boolean ↔ status write semantics (fixture)
 * Read map: `'active'→true`, `'inactive'→false`, default `false` (so
 * `'suspended'` reads as `false`). Write inverse is the bijective case subset:
 * `true→'active'`, `false→'inactive'`. An old-client **patch that omits
 * `active` does not touch `status`** (unknown-field preservation). Explicit
 * `active=false` writes `'inactive'` and does **not** preserve `'suspended'` —
 * preserving suspended would need a read-modify conditional write outside this
 * pure adapter. Industry (physical-only, nullable) is never present in
 * consumer patches, so updates never erase it.
 *
 * ### Permission lineage
 * Policy field sets and row predicates use **stable physical field IDs**. No
 * consumer→physical predicate rewrite is required. Authorizing an adapted
 * query checks every physical field the rewritten query touches (including
 * map sources such as `fld_status` behind `fld_active`).
 *
 * ### Omitted mapping kinds
 * `concat` / `split` are not offered: invertibility and exact filter rewrite
 * cannot be guaranteed within the bounded grammar.
 */

export { ADAPTER_IR_VERSION, MAX_ADAPTER_FIELDS_PER_TABLE, MAX_MAP_CASES } from './limits.js';

export type {
  AdapterIR,
  AdapterTableEntry,
  AdapterFieldEntry,
  AdapterDiagnostic,
  ValidateAdapterResult,
  FieldMapping,
  MapCase,
  MappingCapabilities,
  MappingKind,
  SchemaRef,
  ExplicitMappings,
  ExplicitFieldMapping,
  RequiredMapping,
  DeriveAdapterResult,
  DiagnosticSeverity,
} from './types.js';

export { adapterIrSchema, explicitMappingsSchema, fieldMappingSchema } from './ir-schema.js';
export { canonicalizeAdapter } from './canonicalize.js';
export { adapterDigest } from './digest.js';
export { validateAdapterIR } from './validate.js';
export { deriveAdapter } from './derive.js';
export { losslessCast, isAllowedCast } from './casts.js';
export { inferCapabilities, physicalFieldsOf } from './capabilities.js';
export { resolveQuery, type ResolveQueryOptions } from './resolve.js';
export { translateRowOut, translatePatchIn } from './translate.js';
export {
  authorizeAdapted,
  authorizeConsumerFields,
  mapFieldSetToPhysical,
  requiredPhysicalFields,
  assertPhysicalFieldsAllowed,
  rewriteRowPredicate,
  type AuthorizeAdaptedInput,
} from './authorize.js';
export { adapterScalarSchema, type AdapterScalar, scalarsEqual, scalarKey } from './wire-value.js';
