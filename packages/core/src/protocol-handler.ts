import {
  CorrelationId,
  PlatformError,
  SUPPORTED_PROTOCOL_VERSIONS,
  fail,
  handshakeRequestSchema,
  invocationRequestSchema,
  isJsonValue,
  negotiateProtocol,
  newId,
  ok,
  findCapability,
  satisfies,
  type CallerScope,
  type CapabilityDiscovery,
  type HandshakeResponse,
  type InvocationResponse,
  type ServerInfo,
  type WireResult,
} from '@meitheal/contracts';
import type { CapabilityRegistryPort, DispatcherPort } from './ports.js';

/**
 * Context established by the TRUSTED transport layer after authenticating the caller.
 * `scope` is never taken from the request payload.
 */
export interface TrustedRequestContext {
  scope: CallerScope;
}

export interface ProtocolHandlerDeps {
  server: ServerInfo;
  capabilities: CapabilityRegistryPort;
  dispatcher: DispatcherPort;
  /** Upper bound for invocations without an explicit deadline. */
  defaultDeadlineMs?: number;
}

export interface ProtocolHandler {
  handshake(raw: unknown): Promise<WireResult<HandshakeResponse>>;
  capabilities(
    context: TrustedRequestContext | undefined,
  ): Promise<WireResult<CapabilityDiscovery>>;
  invoke(raw: unknown, context: TrustedRequestContext): Promise<WireResult<InvocationResponse>>;
}

function correlationFrom(raw: unknown): string {
  if (typeof raw === 'object' && raw !== null && 'correlationId' in raw) {
    const parsed = CorrelationId.safeParse((raw as { correlationId: unknown }).correlationId);
    if (parsed.success) return parsed.data;
  }
  return newId('cor');
}

function issues(error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }) {
  return error.issues
    .slice(0, 20)
    .map((i) => ({ path: i.path.map(String).join('.'), message: i.message }));
}

export function createProtocolHandler(deps: ProtocolHandlerDeps): ProtocolHandler {
  const defaultDeadlineMs = deps.defaultDeadlineMs ?? 30_000;

  return {
    async handshake(raw) {
      const correlationId = newId('cor');
      try {
        const parsed = handshakeRequestSchema.safeParse(raw);
        if (!parsed.success) {
          throw new PlatformError('INVALID_REQUEST', 'Malformed handshake request', {
            details: { issues: issues(parsed.error) },
          });
        }
        const { protocolVersion } = negotiateProtocol(parsed.data, deps.server);
        const capabilities = await deps.capabilities.discover(undefined);
        const missing = parsed.data.requiredCapabilities.filter(
          (need) => findCapability(capabilities, need.id, need.range) === undefined,
        );
        if (missing.length > 0) {
          throw new PlatformError(
            'CAPABILITY_UNAVAILABLE',
            'Required capabilities are unavailable',
            {
              details: { missing: missing.map((m) => ({ id: m.id, range: m.range })) },
            },
          );
        }
        return ok({
          protocolVersion,
          runtime: deps.server.runtime,
          sdkRange: deps.server.sdkRange,
          capabilities,
          correlationId,
        } as HandshakeResponse);
      } catch (error) {
        return fail(error, correlationId);
      }
    },

    async capabilities(context) {
      const correlationId = newId('cor');
      try {
        return ok(await deps.capabilities.discover(context?.scope));
      } catch (error) {
        return fail(error, correlationId);
      }
    },

    async invoke(raw, context) {
      const correlationId = correlationFrom(raw);
      try {
        const parsed = invocationRequestSchema.safeParse(raw);
        if (!parsed.success) {
          throw new PlatformError('INVALID_REQUEST', 'Malformed invocation request', {
            details: { issues: issues(parsed.error) },
          });
        }
        const request = parsed.data;
        if (!SUPPORTED_PROTOCOL_VERSIONS.some((v) => satisfies(request.protocolVersion, `=${v}`))) {
          throw new PlatformError('UNSUPPORTED_PROTOCOL', 'Unsupported protocol version', {
            details: { reason: 'protocol', serverSupported: [...SUPPORTED_PROTOCOL_VERSIONS] },
          });
        }

        const controller = new AbortController();
        const deadlineMs = request.deadlineMs ?? defaultDeadlineMs;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(
              new PlatformError('DEADLINE_EXCEEDED', 'Invocation deadline exceeded', {
                correlationId,
              }),
            );
          }, deadlineMs);
        });
        try {
          const output = await Promise.race([
            deps.dispatcher.dispatch({ request, scope: context.scope }, controller.signal),
            deadline,
          ]);
          if (!isJsonValue(output)) {
            throw new PlatformError('INTERNAL', 'Function returned a non-JSON value', {
              correlationId,
            });
          }
          return ok({ correlationId: request.correlationId, output });
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      } catch (error) {
        return fail(error, correlationId);
      }
    },
  };
}
