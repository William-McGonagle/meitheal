import {
  PlatformError,
  fail,
  newId,
  type CallerScope,
  type CapabilityDiscovery,
  type HandshakeRequest,
  type InvocationRequest,
  type JsonValue,
  type ServerInfo,
  type Transport,
  type WireResult,
  capabilityDiscoverySchema,
} from '@meitheal/contracts';
import {
  createProtocolHandler,
  type CapabilityRegistryPort,
  type DispatcherPort,
  type ProtocolHandler,
} from '@meitheal/core';

/**
 * Test doubles. Everything exported here is explicitly named as a fixture/test double and must never be
 * selected as a production implementation.
 */

/** Fixed, valid scope for tests. Not a real identity. */
export function testScope(overrides: Partial<CallerScope> = {}): CallerScope {
  return {
    workspaceId: newId('ws'),
    environmentId: newId('env'),
    actor: { kind: 'user', id: newId('usr') },
    depth: 0,
    ...overrides,
  } as CallerScope;
}

export function fixtureCapabilities(
  capabilities: Array<Record<string, unknown>> = [
    { id: 'storage', version: '1.0.0', status: 'available' },
  ],
): CapabilityRegistryPort {
  const discovery: CapabilityDiscovery = capabilityDiscoverySchema.parse({ capabilities });
  return { discover: async () => discovery };
}

export type EchoFunction = (input: JsonValue, scope: CallerScope) => Promise<JsonValue> | JsonValue;

/** TEST DOUBLE dispatcher: maps function IDs to in-test handlers. Unknown IDs fail with NOT_FOUND. */
export function createFixtureDispatcher(
  functions: Record<string, EchoFunction> = {},
): DispatcherPort {
  const table: Record<string, EchoFunction> = { 'fixture.echo': (input) => input, ...functions };
  return {
    async dispatch(envelope, signal) {
      const fn = table[envelope.request.target.id];
      if (!fn)
        throw new PlatformError('NOT_FOUND', `Function not found: ${envelope.request.target.id}`);
      if (signal.aborted) throw new PlatformError('CANCELLED', 'Cancelled');
      return fn(envelope.request.input, envelope.scope);
    },
  };
}

export const FIXTURE_SERVER_INFO: ServerInfo = {
  runtime: { kind: 'local-runner', version: '0.0.0' },
  protocolVersions: ['1.0.0'],
  sdkRange: '^0.0.0 || ^1.0.0',
};

export interface FixtureTransport extends Transport {
  /** Send an arbitrary (possibly malformed) payload to an operation, bypassing client-side typing. */
  sendRaw(
    operation: 'handshake' | 'invoke' | 'capabilities',
    payload: unknown,
  ): Promise<WireResult<unknown>>;
}

/**
 * TEST DOUBLE transport that routes to a ProtocolHandler in-process. Payloads are round-tripped through
 * JSON so only wire-representable data crosses the boundary, as with a real transport.
 */
export function createInProcessTransport(
  handler: ProtocolHandler,
  scope: CallerScope = testScope(),
): FixtureTransport {
  const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const send: FixtureTransport['sendRaw'] = async (operation, payload) => {
    try {
      const body = payload === undefined ? undefined : wire(payload);
      switch (operation) {
        case 'handshake':
          return wire(await handler.handshake(body));
        case 'invoke':
          return wire(await handler.invoke(body, { scope }));
        case 'capabilities':
          return wire(await handler.capabilities({ scope }));
      }
    } catch (error) {
      return fail(error);
    }
  };
  return {
    sendRaw: send,
    handshake: (request: HandshakeRequest) => send('handshake', request) as never,
    invoke: (request: InvocationRequest) => send('invoke', request) as never,
    capabilities: () => send('capabilities', undefined) as never,
  };
}

export interface FixtureRuntimeOptions {
  capabilities?: CapabilityRegistryPort;
  dispatcher?: DispatcherPort;
  server?: ServerInfo;
  scope?: CallerScope;
}

/** Convenience: handler + in-process transport wired with fixtures. */
export function createFixtureRuntime(options: FixtureRuntimeOptions = {}): {
  handler: ProtocolHandler;
  transport: FixtureTransport;
} {
  const handler = createProtocolHandler({
    server: options.server ?? FIXTURE_SERVER_INFO,
    capabilities: options.capabilities ?? fixtureCapabilities(),
    dispatcher: options.dispatcher ?? createFixtureDispatcher(),
  });
  return { handler, transport: createInProcessTransport(handler, options.scope) };
}

/**
 * Explicit simulated service adapters for tests (Phase 13.06).
 * Named *Fixture* so they are never selected as production implementations.
 */
export interface ServiceAdapterFixtureResult {
  readonly simulated: true;
  readonly fixtureId: string;
}

export function createEmailFixture(): {
  send(input: {
    to: string;
    subject: string;
    body: string;
  }): ServiceAdapterFixtureResult & { messageId: string; delivered: false };
} {
  return {
    send(input) {
      void input;
      return {
        simulated: true,
        fixtureId: 'email.local.mock',
        messageId: `simmsg_${globalThis.crypto.randomUUID().replaceAll('-', '')}`,
        delivered: false,
      };
    },
  };
}

export function createAiFixture(): {
  generate(input: {
    prompt: string;
  }): ServiceAdapterFixtureResult & { text: string; charged: false };
} {
  return {
    generate(input) {
      return {
        simulated: true,
        fixtureId: 'ai.local.mock',
        text: `[simulated] ${input.prompt.slice(0, 200)}`,
        charged: false,
      };
    },
  };
}

export function createHttpFixture(
  allowedUrls: readonly string[] = ['https://fixture.local/http'],
): {
  request(input: {
    method: string;
    url: string;
    body?: JsonValue;
  }): ServiceAdapterFixtureResult & { status: number; body: JsonValue };
} {
  const allow = new Set(allowedUrls);
  return {
    request(input) {
      if (!allow.has(input.url)) {
        throw new PlatformError(
          'CAPABILITY_UNAVAILABLE',
          'Capability "http" is unavailable: outbound disabled',
          { details: { capability: 'http' } },
        );
      }
      return {
        simulated: true,
        fixtureId: 'http.local.mock',
        status: 200,
        body: { simulated: true, echo: input.body ?? null },
      };
    },
  };
}

export function createConnectionsFixture(knownIds: readonly string[] = ['fixture.connection']): {
  get(connectionId: string): ServiceAdapterFixtureResult & {
    connectionId: string;
    status: 'ready' | 'missing';
  };
} {
  const known = new Set(knownIds);
  return {
    get(connectionId) {
      return {
        simulated: true,
        fixtureId: 'connections.local.mock',
        connectionId,
        status: known.has(connectionId) ? 'ready' : 'missing',
      };
    },
  };
}

// ---- Phase 15.01 runner-backed helpers ---------------------------------------

export {
  createControllableClockFixture,
  TestClock,
  type ControllableClockFixture,
} from './clock.js';
export { testkitHttpCall, type TestkitHttpRes, type TestkitJson } from './http.js';
export {
  createTestSession,
  ensurePersonaSession,
  sessionHeaders,
  type LocalPersonaRole,
  type TestSession,
} from './personas.js';
export { grantFixture, grantUserResource, revokeGrantFixture } from './grants.js';
export { createTestWorkspace, type TestWorkspace, type TestWorkspaceOptions } from './workspace.js';
export { adminCallFunction, invokeFunctionFixture, sessionCallFunction } from './invoke.js';
export { advanceEvents, replayDeadLetterFixture, stepEventsOnce } from './events.js';
export { advanceWorkflows, stepWorkflowsOnce } from './workflows.js';
export { createUiSessionHarness, type UiSessionHarness } from './ui.js';
export type {
  TestkitEventsService,
  TestkitFunctionInvoker,
  TestkitRunningRunner,
  TestkitStartRunner,
  TestkitStartRunnerOptions,
  TestkitWorkflowsService,
} from './runner-types.js';
