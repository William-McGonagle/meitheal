import { createHttpTransport, type HttpTransport } from '@meitheal/sdk';
import type { ReadQueryJson } from './records-query';
import type {
  RemoteUiActionRequest,
  RemoteUiActionResult,
  RemoteUiMountRequest,
  RemoteUiMountResult,
  RemoteUiTransport,
  RemoteUiViewSummary,
} from './remote-ui/transport';
import { RemoteUiTransportError } from './remote-ui/transport';

export interface SessionUser {
  id: string;
  displayName: string;
  roles: string[];
}

export interface SessionInfo {
  user: SessionUser;
  csrfToken: string;
}

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(
  method: string,
  path: string,
  init: { body?: unknown; csrf?: string } = {},
): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    redirect: 'error',
    headers: {
      accept: 'application/json',
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(init.csrf === undefined ? {} : { 'x-csrf-token': init.csrf }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  let parsed: { ok?: boolean; data?: T; error?: { code?: string; message?: string } } = {};
  try {
    parsed = (await response.json()) as typeof parsed;
  } catch {
    /* non-JSON body */
  }
  if (parsed.ok === true) return parsed.data as T;
  throw new ApiError(
    parsed.error?.code ?? 'INTERNAL',
    parsed.error?.message ?? `Request failed (HTTP ${response.status})`,
    response.status,
  );
}

/** Redeem the single-use code from `platform open`. The session itself lives in an HttpOnly cookie. */
export const exchangeCode = (code: string) =>
  request<SessionInfo>('POST', '/auth/exchange', { body: { code } });
export const currentSession = () => request<SessionInfo>('GET', '/auth/session');
export const signOut = (csrf: string) =>
  request<Record<string, never>>('POST', '/auth/logout', { body: {}, csrf });

export interface WorkspaceOverview {
  workspace: { id: string; name: string | null; createdAt: string };
  runner: { version: string; epoch: number; instanceId: string; uptimeMs: number };
  user: SessionUser;
}
export const getWorkspace = () => request<WorkspaceOverview>('GET', '/api/workspace');
export const getAccess = () => request<{ permissions: string[] }>('GET', '/api/access');
/** Dev overlay hot-reload signal (Phase 14). Poll `reloadEpoch` and soft-reload when it changes. */
export const getDevStatus = () =>
  request<{
    reloadEpoch: number;
    linkedApps: Array<{ appId: string; trusted: boolean; relativePath: string | null }>;
    note: string;
  }>('GET', '/api/dev');
export const getLogs = (lines = 200) =>
  request<{ lines: string[] }>('GET', `/api/logs?lines=${lines}`);
export const getUsers = () =>
  request<{ users: Array<SessionUser & { disabled: boolean }> }>('GET', '/api/users');

export interface DatabaseDeployment {
  id: string;
  schemaId: string;
  version: string;
  generation: number;
  deployedAt: string;
}

export interface DatabaseInventoryItem {
  alias: string;
  id: string;
  status: 'active' | 'retired';
  createdAt: string;
  sizeBytes: number | null;
  deployments: DatabaseDeployment[];
}

export const getDatabases = () =>
  request<{ databases: DatabaseInventoryItem[] }>('GET', '/api/databases');

export interface SchemaVersionSummary {
  version: string;
  digest: string;
  createdAt: string;
}

export interface SchemaCatalogItem {
  schemaId: string;
  versions: SchemaVersionSummary[];
}

export const getSchemas = () => request<{ schemas: SchemaCatalogItem[] }>('GET', '/api/schemas');

export type FieldTypeKind =
  | 'uuid'
  | 'text'
  | 'integer'
  | 'bigint'
  | 'decimal'
  | 'boolean'
  | 'enum'
  | 'json'
  | 'timestamp'
  | 'date';

export type FieldType =
  | { kind: 'uuid' }
  | { kind: 'text' }
  | { kind: 'integer' }
  | { kind: 'bigint' }
  | { kind: 'decimal'; precision: number; scale: number }
  | { kind: 'boolean' }
  | { kind: 'enum'; values: readonly string[] }
  | { kind: 'json' }
  | { kind: 'timestamp' }
  | { kind: 'date' };

export type DefaultValue =
  | { kind: 'literal'; value: string | number | boolean }
  | { kind: 'generated'; value: 'uuid' | 'now' };

export type FieldReference =
  | {
      kind: 'same-db';
      tableId: string;
      onDelete: 'restrict' | 'set-null' | 'cascade';
      cascadeRisky?: boolean;
    }
  | {
      kind: 'cross-db';
      schemaId: string;
      tableId: string;
      onDelete: 'restrict' | 'set-null' | 'cascade';
      cascadeRisky?: boolean;
    }
  | {
      kind: 'platform-user';
      onDelete: 'restrict' | 'set-null' | 'cascade';
      cascadeRisky?: boolean;
    };

export interface SchemaField {
  id: string;
  name: string;
  type: FieldType;
  nullable: boolean;
  unique: boolean;
  default?: DefaultValue;
  references?: FieldReference;
}

export interface SchemaIndex {
  id: string;
  name: string;
  fieldIds: string[];
  unique: boolean;
}

export type CheckConstraint =
  | {
      kind: 'comparison';
      fieldId: string;
      op: 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte';
      value: string | number | boolean;
    }
  | {
      kind: 'in-set';
      fieldId: string;
      values: readonly (string | number | boolean)[];
    }
  | { kind: 'not-null'; fieldId: string }
  | {
      kind: 'length';
      fieldId: string;
      min?: number;
      max?: number;
    }
  | { kind: 'and'; children: readonly CheckConstraint[] }
  | { kind: 'or'; children: readonly CheckConstraint[] }
  | { kind: 'not'; child: CheckConstraint };

export interface SchemaCheck {
  id: string;
  name: string;
  constraint: CheckConstraint;
}

export interface SchemaTable {
  id: string;
  name: string;
  primaryKey: string[];
  fields: SchemaField[];
  indexes: SchemaIndex[];
  checks: SchemaCheck[];
}

export interface SchemaIR {
  id: string;
  version: string;
  tables: SchemaTable[];
}

export interface SchemaVersionDetail {
  schemaId: string;
  version: string;
  digest: string;
  createdAt: string;
  dependencies: Array<{ schemaId: string; version: string }>;
  definition: SchemaIR;
}

export const getSchemaVersion = (schemaId: string, version: string) =>
  request<{ schema: SchemaVersionDetail }>(
    'GET',
    `/api/schemas/version?schemaId=${encodeURIComponent(schemaId)}&version=${encodeURIComponent(version)}`,
  );

export type SchemaChangeClassification = 'safe' | 'needs-mapping' | 'breaking';
export type SemverBump = 'none' | 'patch' | 'minor' | 'major';

export interface SchemaChange {
  code: string;
  classification: SchemaChangeClassification;
  path: string;
  preview: string;
}

export interface SchemaDiffResult {
  suggestedBump: SemverBump;
  changes: SchemaChange[];
}

export const getSchemaDiff = (schemaId: string, from: string, to: string) =>
  request<{ diff: SchemaDiffResult }>(
    'GET',
    `/api/schemas/diff?schemaId=${encodeURIComponent(schemaId)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
  );

export type QueryRow = Record<string, unknown> & { _platform_rev?: number };

export type DataQueryResult =
  | { kind: 'row'; row: QueryRow | null }
  | { kind: 'rows'; rows: QueryRow[]; nextCursor?: string }
  | { kind: 'count'; count: number }
  | { kind: 'aggregates'; aggregates: Record<string, unknown> }
  | { kind: 'write'; row: QueryRow | null; revision?: number }
  | { kind: 'batch'; results: DataQueryResult[] };

export function queryData(
  csrf: string,
  body: { database: string; schemaId: string; query: ReadQueryJson },
): Promise<{ result: DataQueryResult }> {
  return request<{ result: DataQueryResult }>('POST', '/api/data/query', { body, csrf });
}

export type ConfigValueView = string | { secret: true; set: boolean };

export interface AppGrantView {
  resource: string;
  operations: string[];
  fields?: string[] | null;
}

export interface AppDependencyView {
  kind: string;
  id: string;
  version: string;
  providerAppId?: string;
}

export interface AppSchemaBindingView {
  schemaId: string;
  version: string;
  digest: string;
  databaseAlias: string;
  databaseId: string;
}

export interface AppInventoryItem {
  appId: string;
  name: string;
  version: string;
  status: 'active' | 'disabled';
  artifactDigest: string;
  manifestDigest: string;
  installationId: string | null;
  grantsApproved: AppGrantView[];
  grantsRequested: AppGrantView[];
  configuration: Record<string, ConfigValueView>;
  dependencies: AppDependencyView[];
  schemaBindings: AppSchemaBindingView[];
}

export const getApps = () =>
  request<{
    apps: AppInventoryItem[];
    activeReleaseId: string | null;
    activeReleaseDigest: string | null;
  }>('GET', '/api/apps');

export const getAppInfo = (id: string) =>
  request<{ app: AppInventoryItem; activeReleaseId: string | null }>(
    'GET',
    `/api/apps/info?id=${encodeURIComponent(id)}`,
  );

export interface ReleaseAppPinView {
  appId: string;
  version: string;
  status: string;
  artifactDigest: string;
}

export interface ReleaseSummary {
  releaseId: string;
  digest: string;
  parentReleaseId: string | null;
  createdAt: string;
  state: string;
  activatedAt: string | null;
  active: boolean;
  apps: ReleaseAppPinView[];
}

export const getReleases = () =>
  request<{ activeReleaseId: string | null; releases: ReleaseSummary[] }>('GET', '/api/releases');

export interface ReleaseDiffView {
  added: ReleaseAppPinView[];
  removed: ReleaseAppPinView[];
  upgraded: Array<{ appId: string; from: ReleaseAppPinView; to: ReleaseAppPinView }>;
  unchanged: ReleaseAppPinView[];
}

export const getReleaseDiff = (from: string, to: string) =>
  request<{ diff: ReleaseDiffView; from: string; to: string }>(
    'GET',
    `/api/releases/diff?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
  );

export interface FunctionSchemaSummaryView {
  type: string | null;
  title: string | null;
  propertyKeys: string[];
  required: string[];
}

export interface FunctionCatalogItemView {
  contractId: string;
  version: string;
  appId: string;
  appVersion: string;
  effects: string[];
  idempotent: boolean;
  deadlineMs: number;
  maxDeadlineMs: number;
  declaredGrants: Array<{
    resource: string;
    operations: string[];
    fields?: string[] | null;
  }>;
  inputSchema: FunctionSchemaSummaryView;
  outputSchema: FunctionSchemaSummaryView;
}

export interface FunctionCatalogDetailView extends FunctionCatalogItemView {
  inputSchemaFull: Record<string, unknown>;
  outputSchemaFull: Record<string, unknown>;
  errors: string[];
  requires: Array<{ id: string; minProtocol?: string }>;
}

export interface FunctionLogEntryView {
  at: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  correlationId?: string;
  invocationId?: string;
  contractId?: string;
  fields?: Record<string, unknown>;
}

export const getFunctions = () =>
  request<{
    activeReleaseId: string | null;
    functions: FunctionCatalogItemView[];
    testMode: boolean;
  }>('GET', '/api/functions');

export const getFunctionInfo = (id: string, version?: string) => {
  const q = new URLSearchParams({ id });
  if (version !== undefined) q.set('version', version);
  return request<{ function: FunctionCatalogDetailView; testMode: boolean }>(
    'GET',
    `/api/functions/info?${q.toString()}`,
  );
};

export const getFunctionLogs = (
  opts: {
    limit?: number;
    contractId?: string;
    correlationId?: string;
  } = {},
) => {
  const q = new URLSearchParams();
  if (opts.limit !== undefined) q.set('limit', String(opts.limit));
  if (opts.contractId !== undefined) q.set('contractId', opts.contractId);
  if (opts.correlationId !== undefined) q.set('correlationId', opts.correlationId);
  const qs = q.toString();
  return request<{ logs: FunctionLogEntryView[] }>(
    'GET',
    `/api/function-logs${qs ? `?${qs}` : ''}`,
  );
};

export function invokeFunction(
  csrf: string,
  body: {
    contractId: string;
    version?: string;
    input: unknown;
    idempotencyKey?: string;
    as?: string;
  },
): Promise<{ output: unknown; correlationId: string }> {
  return request<{ output: unknown; correlationId: string }>('POST', '/api/functions/invoke', {
    body,
    csrf,
  });
}

// ---- Workflows (Phase 12) -------------------------------------------------------

export interface WorkflowRunView {
  id: string;
  workflowId: string;
  workflowVersion: string;
  status: string;
  createdAt: string;
}

export interface WorkflowApprovalView {
  id: string;
  runId: string;
  stepId: string;
  status: string;
}

export const getWorkflowRuns = () =>
  request<{ runs: WorkflowRunView[]; workflows: unknown[] }>('GET', '/api/workflows/runs');

export const getWorkflowApprovals = () =>
  request<{ approvals: WorkflowApprovalView[] }>('GET', '/api/workflows/approvals');

export function decideWorkflowApproval(
  csrf: string,
  body: { id: string; decision: 'approved' | 'denied'; comment?: string },
): Promise<{ runId: string; status: string }> {
  return request<{ runId: string; status: string }>('POST', '/api/approvals/decide', {
    body,
    csrf,
  });
}

// ---- Interfaces / extensions (Phase 11) -----------------------------------------

export interface InterfaceCatalogItem {
  interfaceId: string;
  version: string;
  kind: string;
  providerAppId: string;
  providerVersion: string;
  route?: string;
  surfaceSlots: string[];
  slots: Array<{
    id: string;
    kind?: string;
    multiplicity?: string;
    required?: boolean;
    max?: number;
    accepts?: string[];
    actions?: string[];
  }>;
  adapters?: string[];
}

export interface ContributionStatusView {
  appId: string;
  appVersion: string;
  extensionId: string;
  contributionId: string;
  interfaceId: string;
  declaredSlot: string;
  slot: string;
  viewId: string;
  title: string;
  order: number;
  roles?: string[];
  actions: string[];
  state: string;
  reason?: string;
  adaptedFrom?: string;
}

export interface InterfaceInspectView {
  interface: InterfaceCatalogItem;
  slots: Array<{
    slotId: string;
    kind?: string;
    multiplicity?: string;
    required?: boolean;
    max?: number;
    accepts?: string[];
    actions?: string[];
    contributions: ContributionStatusView[];
  }>;
  implementations: Array<{
    appId: string;
    appVersion: string;
    viewId: string;
    title: string;
    compatible: boolean;
    reason?: string;
  }>;
  selected?: { appId: string; viewId: string };
}

export const getInterfaces = () =>
  request<{ interfaces: InterfaceCatalogItem[] }>('GET', '/api/interfaces');
export const getInterfaceInfo = (id: string) =>
  request<InterfaceInspectView>('GET', `/api/interfaces/info?id=${encodeURIComponent(id)}`);
export const setInterfaceContribution = (
  csrf: string,
  body: {
    appId: string;
    extensionId: string;
    contributionId: string;
    enabled: boolean;
    order?: number | null;
    roles?: string[] | null;
  },
) =>
  request<{ contribution: ContributionStatusView | null }>('POST', '/api/interfaces/contribution', {
    body,
    csrf,
  });
export const selectInterfaceImplementation = (
  csrf: string,
  body: { interfaceId: string; appId: string; viewId: string },
) =>
  request<{ selected: { appId: string; viewId: string } }>('POST', '/api/interfaces/select', {
    body,
    csrf,
  });
export const previewInterface = (
  csrf: string,
  body: { interfaceId: string; context?: Record<string, unknown> },
) =>
  request<{
    tree: unknown;
    protocolVersion: string;
    implementation: { appId: string; viewId: string };
    isolated: Array<{ key: string; slotId: string; reason: string }>;
  }>('POST', '/api/interfaces/preview', { body, csrf });

/** SDK transport over the same authenticated gateway every other caller uses (cookie + CSRF). */
export function createShellTransport(csrf: string): HttpTransport {
  return createHttpTransport({
    baseUrl: window.location.origin,
    credentials: 'same-origin',
    headers: () => ({ 'x-csrf-token': csrf }),
  });
}

// ---- Remote UI transport (Phase 10.05 shell half) --------------------------------

export type { RemoteUiTransport, RemoteUiViewSummary };

async function uiRequest<T>(
  method: string,
  path: string,
  init: { body?: unknown; csrf?: string } = {},
): Promise<T> {
  try {
    return await request<T>(method, path, init);
  } catch (error) {
    if (error instanceof ApiError) {
      const retryable = error.status >= 500 || error.status === 0;
      throw new RemoteUiTransportError(error.message, retryable, error.code, error.status);
    }
    throw new RemoteUiTransportError(error instanceof Error ? error.message : String(error), true);
  }
}

export const listUiViews = (csrf: string) =>
  uiRequest<{ views: RemoteUiViewSummary[] }>('GET', '/api/ui/views', { csrf });

export function createRemoteUiTransport(csrf: string): RemoteUiTransport {
  return {
    listViews: () => listUiViews(csrf),
    mount: (body: RemoteUiMountRequest) =>
      uiRequest<RemoteUiMountResult>('POST', '/api/ui/mount', { body, csrf }),
    action: (body: RemoteUiActionRequest) =>
      uiRequest<RemoteUiActionResult>('POST', '/api/ui/action', { body, csrf }),
    unmount: (body: { sessionId: string }) =>
      uiRequest<Record<string, never>>('POST', '/api/ui/unmount', { body, csrf }).then(
        () => undefined,
      ),
  };
}
