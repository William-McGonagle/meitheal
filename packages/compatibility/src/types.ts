import type { AdapterScalar } from './wire-value.js';
import type { ADAPTER_IR_VERSION } from './limits.js';

/**
 * Closed set of bounded pure mapping expressions.
 *
 * ## Design decisions
 *
 * - **No concat/split**: invertibility and exact filter rewrite cannot be guaranteed
 *   within the bounded grammar without inventing separators; omitted intentionally.
 * - **Lossless casts only**: see `LOSSLESS_CASTS` in `casts.ts`.
 * - **Map direction**: `cases[].from` is the **physical** value; `cases[].to` is the
 *   **consumer** value. Read = from→to; write inverse requires unique `to` values.
 * - **Map default**: optional consumer value for unmapped physical values on read
 *   (e.g. status `'suspended'` → `active: false`). Default does not participate in
 *   the write inverse — writing the default consumer value uses the unique case
 *   target when bijective among cases, else write is rejected.
 */

export type MappingKind = 'field' | 'cast' | 'constant' | 'map' | 'default' | 'coalesce';

export type FieldMapping =
  | { readonly kind: 'field'; readonly physicalFieldId: string }
  | {
      readonly kind: 'cast';
      readonly physicalFieldId: string;
      readonly from: string;
      readonly to: string;
    }
  | { readonly kind: 'constant'; readonly value: AdapterScalar }
  | {
      readonly kind: 'map';
      readonly physicalFieldId: string;
      readonly cases: readonly MapCase[];
      readonly default?: AdapterScalar;
    }
  | {
      readonly kind: 'default';
      readonly physicalFieldId: string;
      readonly value: AdapterScalar;
    }
  | {
      readonly kind: 'coalesce';
      readonly physicalFieldIds: readonly string[];
    };

export interface MapCase {
  readonly from: AdapterScalar;
  readonly to: AdapterScalar;
}

/**
 * Per-field inverse / projection capabilities.
 *
 * - `readable`: physical → consumer projection is defined
 * - `writable`: consumer value → physical value with an explicit inverse
 * - `filterable`: a consumer predicate can be rewritten onto physical fields exactly
 * - `sortable`: ordering on the consumer field rewrites onto a single physical field
 *   with order preserved (maps that are not order-preserving are not sortable)
 */
export interface MappingCapabilities {
  readonly readable: boolean;
  readonly writable: boolean;
  readonly filterable: boolean;
  readonly sortable: boolean;
}

export interface AdapterFieldEntry {
  readonly consumerFieldId: string;
  readonly mapping: FieldMapping;
  readonly capabilities: MappingCapabilities;
}

export interface AdapterTableEntry {
  readonly consumerTableId: string;
  readonly physicalTableId: string;
  readonly fields: readonly AdapterFieldEntry[];
}

export interface SchemaRef {
  readonly id: string;
  readonly version: string;
  readonly digest?: string;
}

export interface AdapterIR {
  readonly irVersion: typeof ADAPTER_IR_VERSION;
  readonly consumerSchema: SchemaRef;
  readonly physicalSchema: SchemaRef;
  readonly tables: readonly AdapterTableEntry[];
}

export type DiagnosticSeverity = 'error' | 'warning';

export interface AdapterDiagnostic {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly severity: DiagnosticSeverity;
}

export interface ValidateAdapterResult {
  readonly ok: boolean;
  readonly diagnostics: readonly AdapterDiagnostic[];
}

/**
 * Authoring format for explicit mappings a package ships when auto-derivation
 * cannot prove safety (enum changes, boolean↔enum, lossy types, removals).
 */
export interface ExplicitFieldMapping {
  readonly consumerTableId: string;
  readonly consumerFieldId: string;
  readonly mapping: FieldMapping;
}

export interface ExplicitMappings {
  readonly fields: readonly ExplicitFieldMapping[];
}

export interface RequiredMapping {
  readonly consumerTableId: string;
  readonly consumerFieldId: string;
  readonly reason: string;
  readonly code: string;
}

export interface DeriveAdapterResult {
  readonly adapter?: AdapterIR;
  readonly diagnostics: readonly AdapterDiagnostic[];
  readonly requiredMappings: readonly RequiredMapping[];
}
