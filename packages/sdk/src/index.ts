import {
  CLIENT_PROTOCOL_RANGE,
  PlatformError,
  invocationRequestSchema,
  newId,
  requireCapability,
  unwrap,
  type CallOptions,
  type CapabilityDescriptor,
  type CapabilityDiscovery,
  type HandshakeResponse,
  type JsonValue,
  type Transport,
} from '@meitheal/contracts';

export * from '@meitheal/contracts';

export const SDK_NAME = '@meitheal/sdk';
/** Replaced at release time; keep in sync with package.json (checked by tests). */
export const SDK_VERSION = '0.0.0';

export interface ClientOptions {
  transport: Transport;
  /** Capabilities that must be available; connect() fails with CAPABILITY_UNAVAILABLE otherwise. */
  requiredCapabilities?: ReadonlyArray<{ id: string; range?: string }>;
}

export interface InvokeOptions extends CallOptions {
  idempotencyKey?: string;
  deadlineMs?: number;
  /** Exact version or range. Resolution happens on the trusted side against the pinned release. */
  version?: string;
}

/**
 * Transport-agnostic client. Application logic written against this API is identical for the local
 * runner and a hosted runtime; unsupported features surface as CAPABILITY_UNAVAILABLE.
 */
export class PlatformClient {
  readonly #transport: Transport;
  readonly #required: ReadonlyArray<{ id: string; range?: string }>;
  #session: HandshakeResponse | undefined;

  constructor(options: ClientOptions) {
    this.#transport = options.transport;
    this.#required = options.requiredCapabilities ?? [];
  }

  get session(): HandshakeResponse {
    if (!this.#session)
      throw new PlatformError('INVALID_REQUEST', 'Client is not connected; call connect() first');
    return this.#session;
  }

  async connect(options?: CallOptions): Promise<HandshakeResponse> {
    const response = unwrap(
      await this.#transport.handshake(
        {
          sdk: { name: SDK_NAME, version: SDK_VERSION },
          protocol: CLIENT_PROTOCOL_RANGE,
          requiredCapabilities: this.#required.map((c) => ({ id: c.id, range: c.range ?? '*' })),
        },
        options,
      ),
    );
    for (const need of this.#required) {
      requireCapability(response.capabilities, need.id, need.range ?? '*');
    }
    this.#session = response;
    return response;
  }

  async capabilities(options?: CallOptions): Promise<CapabilityDiscovery> {
    void this.session; // asserts connected
    return unwrap(await this.#transport.capabilities(options));
  }

  /** Throws CAPABILITY_UNAVAILABLE unless the negotiated runtime offers the capability. */
  requireCapability(id: string, range = '*'): CapabilityDescriptor {
    return requireCapability(this.session.capabilities, id, range);
  }

  async invoke(
    functionId: string,
    input: JsonValue,
    options: InvokeOptions = {},
  ): Promise<JsonValue> {
    const session = this.session;
    const request = invocationRequestSchema.safeParse({
      protocolVersion: session.protocolVersion,
      correlationId: newId('cor'),
      ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
      target: {
        kind: 'function',
        id: functionId,
        ...(options.version === undefined ? {} : { version: options.version }),
      },
      input,
      ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
    });
    if (!request.success) {
      throw new PlatformError('INVALID_REQUEST', 'Invalid invocation', {
        details: {
          issues: request.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }
    const response = unwrap(await this.#transport.invoke(request.data, options));
    return response.output;
  }
}

export function createClient(options: ClientOptions): PlatformClient {
  return new PlatformClient(options);
}
export * from './http-transport.js';
export {
  createDbClient,
  createTableClient,
  decodeDbRow,
  encodeDbValue,
  type DbConditionalWriteOptions,
  type DbCountOptions,
  type DbFieldKind,
  type DbFieldMeta,
  type DbFindManyOptions,
  type DbFindOptions,
  type DbOrderBy,
  type DbPage,
  type DbRevision,
  type DbRow,
  type DbSortDirection,
  type DbTableClient,
  type DbTableMeta,
  type DbWireLiteral,
  type DbWriteOptions,
  type DbWriteResult,
} from './db-client.js';
export type {
  FunctionAuthSummary,
  FunctionCtx,
  FunctionHandler,
  FunctionDbHandle,
  FunctionDbTable,
  FunctionApps,
  FunctionConfig,
  FunctionLog,
  FunctionEvents,
  FunctionEventsEmitOptions,
  FunctionJobs,
  FunctionJobsEnqueueOptions,
  FunctionUsers,
  FunctionUserProjection,
  FunctionPermissions,
  FunctionStorage,
  FunctionStorageObject,
  FunctionStorageDownloadRef,
  FunctionStoragePutOptions,
  FunctionCache,
  FunctionNotifications,
  FunctionRealtime,
  FunctionEmail,
  FunctionEmailSendResult,
  FunctionAi,
  FunctionAiGenerateResult,
  FunctionHttp,
  FunctionHttpResponse,
  FunctionConnections,
} from './function-ctx.js';

export type {
  UiViewDescriptor,
  UiMountRequest,
  UiMountResponse,
  UiHostEvent,
  UiActionRequest,
  UiActionResponse,
  UiToastPayload,
  UiUnmountRequest,
} from './ui-types.js';
