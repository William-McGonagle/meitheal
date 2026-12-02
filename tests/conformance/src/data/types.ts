/**
 * Adapter-under-test interface for the portable data-gateway conformance suite (06.07).
 * Local SQLite/gateway is the first subject; a future hosted adapter can implement the same surface.
 *
 * Query payloads are opaque AST objects (stable table/field ids). Subjects validate them.
 */

/** Opaque row returned by the subject (stable field ids as keys). */
export type ConformanceRow = Record<string, unknown> & {
  _platform_rev?: number;
  _include?: Record<string, unknown>;
};

export type ConformanceResult =
  | { kind: 'row'; row: ConformanceRow | null }
  | { kind: 'rows'; rows: ConformanceRow[]; nextCursor?: string | undefined }
  | { kind: 'count'; count: number }
  | { kind: 'aggregates'; aggregates: Record<string, unknown> }
  | { kind: 'write'; row: ConformanceRow | null; revision?: number | undefined }
  | { kind: 'batch'; results: ConformanceResult[] }
  | {
      kind: 'refs';
      refs: Array<{ key: unknown; row: ConformanceRow | null; missing: boolean }>;
    };

export type ConformanceActor = {
  /** Stable subject id used by the harness (e.g. 'owner' | 'member' | 'limited'). */
  readonly id: string;
};

/** Dialect-neutral query AST object — validated by the subject. */
export type ConformanceQuery = Record<string, unknown> & { readonly op: string };

export type DataConformanceExecuteRequest = {
  readonly database: string;
  readonly schemaId: string;
  readonly query: ConformanceQuery;
  readonly consumerVersion?: string | undefined;
  readonly actor: ConformanceActor;
};

/**
 * Subject under test. Implementations must use real persistence (no in-memory fakes
 * that silently diverge from SQLite/hosted semantics).
 */
export interface DataAdapterUnderTest {
  readonly name: string;

  /** Primary / secondary logical databases prepared by the subject. */
  readonly databases: {
    readonly primary: string;
    readonly secondary?: string | undefined;
  };

  readonly schemas: {
    readonly primary: string;
    readonly secondary?: string | undefined;
  };

  /** Stable table / field ids exposed by the fixture schema. */
  readonly ids: {
    readonly org: string;
    readonly orgId: string;
    readonly orgName: string;
    readonly customer: string;
    readonly customerId: string;
    readonly customerName: string;
    readonly customerOrgId: string;
    readonly customerAmount: string;
    readonly customerActive: string;
    readonly customerMeta: string;
    readonly customerBig: string;
    readonly note: string;
    readonly noteId: string;
    readonly noteBody: string;
    readonly noteCustomerId: string;
    /** Cross-db FK on notes pointing at a table in the secondary schema/db. */
    readonly noteExtRef?: string | undefined;
    readonly ext: string;
    readonly extId: string;
    readonly extLabel: string;
  };

  /** Actors the harness may use. `owner` must have full access; `denied` must lack table read. */
  readonly actors: {
    readonly owner: ConformanceActor;
    readonly denied: ConformanceActor;
    readonly fieldLimited: ConformanceActor;
  };

  execute(request: DataConformanceExecuteRequest): Promise<ConformanceResult>;

  /**
   * Seed helper — insert fixture rows as the owner. Implementations should use the same
   * gateway path as apps (no SQL side door), or document an equivalent authorized path.
   */
  seed(input: {
    database: string;
    schemaId: string;
    query: ConformanceQuery;
  }): Promise<ConformanceResult>;

  /** Optional: reset mutable fixture state between cases. */
  reset?(): Promise<void>;
}

export type DataConformanceCase = {
  readonly id: string;
  readonly group: string;
  readonly description: string;
  readonly run: (adapter: DataAdapterUnderTest) => Promise<void>;
};

export function isPlatformError(error: unknown): error is {
  code: string;
  message: string;
  name: string;
} {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string' &&
    'name' in error &&
    (error as { name: unknown }).name === 'PlatformError'
  );
}
