import type {
  CallerScope,
  DatabaseAlias,
  Digest,
  InstallationId,
  InvocationEnvelope,
  JsonValue,
  ReleaseId,
  WorkspaceId,
  CapabilityDiscovery,
} from '@meitheal/contracts';

/**
 * Trusted ports. Core depends only on these abstractions; SQLite, the filesystem and process
 * management live in adapter packages. No cloud or provider SDK types may appear here.
 */

export interface ClockPort {
  now(): Date;
  /** Resolves after `ms` of clock time, or rejects with CANCELLED if aborted. A test clock advances explicitly. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

// ---- registry ----------------------------------------------------------------

export interface ResolvedFunction {
  functionId: string;
  /** Exact resolved version, never a range. */
  version: string;
  installationId: InstallationId;
  releaseId: ReleaseId;
  artifactDigest: Digest;
  effects: readonly string[];
}

export interface RegistryPort {
  activeRelease(workspaceId: WorkspaceId): Promise<ReleaseId | undefined>;
  /** Resolve a function target against the pinned release. Returns undefined when unresolved. */
  resolveFunction(
    scope: CallerScope,
    target: { id: string; version?: string | undefined },
  ): Promise<ResolvedFunction | undefined>;
}

// ---- database ----------------------------------------------------------------

export type SqlValue = string | number | bigint | null | Uint8Array;

/** Statements are always parameterized; callers never interpolate values or identifiers into `sql`. */
export interface ParameterizedStatement {
  readonly sql: string;
  readonly params: readonly SqlValue[];
}

export interface SqlExecutor {
  query<Row = Record<string, SqlValue>>(statement: ParameterizedStatement): Promise<Row[]>;
  run(statement: ParameterizedStatement): Promise<{ changes: number }>;
}

export interface DatabaseHandle extends SqlExecutor {
  readonly dialect: {
    readonly name: 'sqlite' | 'postgresql';
    readonly capabilities: readonly string[];
  };
  /** Same-database, bounded transaction. Cross-database ACID is intentionally unavailable. */
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
}

export interface DatabasePort {
  /** Resolve an alias to a handle. The alias is a logical name, never a filesystem path. */
  open(workspaceId: WorkspaceId, alias: DatabaseAlias): Promise<DatabaseHandle>;
  list(workspaceId: WorkspaceId): Promise<readonly DatabaseAlias[]>;
}

// ---- artifacts ---------------------------------------------------------------

export interface ArtifactStorePort {
  /** Content-addressed and immutable: storing equal bytes is idempotent. */
  put(bytes: Uint8Array): Promise<Digest>;
  get(digest: Digest): Promise<Uint8Array | undefined>;
  has(digest: Digest): Promise<boolean>;
}

// ---- dispatcher --------------------------------------------------------------

export interface DispatcherPort {
  /** Executes a resolved invocation. Identity and release come from `envelope.scope`, never from input. */
  dispatch(envelope: InvocationEnvelope, signal: AbortSignal): Promise<JsonValue>;
}

// ---- queue -------------------------------------------------------------------

export interface QueueMessage {
  /** Stable ID: re-enqueueing the same ID is idempotent. */
  id: string;
  topic: string;
  payload: JsonValue;
  availableAt: Date;
}

export interface LeasedMessage extends QueueMessage {
  attempt: number;
  leaseExpiresAt: Date;
}

export interface QueuePort {
  enqueue(message: QueueMessage): Promise<{ inserted: boolean }>;
  lease(topic: string, max: number, leaseMs: number): Promise<LeasedMessage[]>;
  ack(id: string): Promise<void>;
  /** Return to the queue for retry at `retryAt`. */
  nack(id: string, retryAt: Date): Promise<void>;
  deadLetter(id: string, reason: string): Promise<void>;
}

// ---- UI session store --------------------------------------------------------

export interface UiSessionRecord {
  id: string;
  workspaceId: WorkspaceId;
  /** Pinned artifact/release so a session never changes behavior mid-flight. */
  releaseId: ReleaseId;
  artifactDigest: Digest;
  state: JsonValue;
  /** Monotonic sequence number for deduplication and ordering of actions/patches. */
  sequence: number;
  expiresAt: Date;
}

export interface UiSessionStorePort {
  create(session: UiSessionRecord): Promise<void>;
  get(id: string): Promise<UiSessionRecord | undefined>;
  /** Compare-and-set on sequence. Returns false when `expectedSequence` is stale. */
  update(
    id: string,
    expectedSequence: number,
    next: Pick<UiSessionRecord, 'state' | 'sequence' | 'expiresAt'>,
  ): Promise<boolean>;
  delete(id: string): Promise<void>;
}

// ---- capability source -------------------------------------------------------

export interface CapabilityRegistryPort {
  discover(scope: CallerScope | undefined): Promise<CapabilityDiscovery>;
}
