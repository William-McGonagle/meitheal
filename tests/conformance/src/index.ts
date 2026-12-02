import { describe, expect, it } from 'vitest';
import {
  capabilityDiscoverySchema,
  handshakeResponseSchema,
  invocationResponseSchema,
  newId,
  type Transport,
  type WireResult,
} from '@meitheal/contracts';

/**
 * Reusable transport conformance suite. A runtime (local runner, hosted) supplies a target; the same
 * assertions run against every implementation. Passing locally is NOT proof of hosted parity.
 */
export interface ConformanceTarget {
  transport: Transport;
  /** Send an arbitrary payload to an operation, bypassing client typing, returning the wire result. */
  sendRaw(
    operation: 'handshake' | 'invoke' | 'capabilities',
    payload: unknown,
  ): Promise<WireResult<unknown>>;
  /** A function that returns its input unchanged. */
  echoFunctionId: string;
  /** An SDK version the runtime accepts. */
  acceptedSdkVersion: string;
  /** A capability the runtime reports as available (id, version). */
  availableCapability: { id: string; version: string };
}

export interface ConformanceOptions {
  name: string;
  create: () => Promise<ConformanceTarget> | ConformanceTarget;
}

const MALFORMED: Array<[string, unknown]> = [
  ['null', null],
  ['array', []],
  ['string', 'hello'],
  ['number', 42],
  ['empty object', {}],
  ['boolean', true],
];

function expectError(result: WireResult<unknown>, code: string) {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.code).toBe(code);
  expect(typeof result.error.message).toBe('string');
  expect(JSON.stringify(result.error)).not.toMatch(
    /\bat .*\(.*:\d+:\d+\)|\/Users\/|\/home\/|node_modules/,
  );
}

export {
  runDataConformance,
  dataConformanceCases,
  isPlatformError,
  type DataAdapterUnderTest,
  type DataConformanceCase,
  type DataConformanceOptions,
  type ConformanceResult,
  type ConformanceRow,
  type ConformanceActor,
  type ConformanceQuery,
  type DataConformanceExecuteRequest,
} from './data/index.js';

export {
  runFunctionConformance,
  functionConformanceCases,
  type FunctionAdapterUnderTest,
  type FunctionConformanceCase,
  type FunctionConformanceOptions,
} from './functions/index.js';

export {
  loadConformanceFixture,
  listConformanceSuites,
  type ConformanceFixtureManifest,
  type ConformanceSuiteName,
} from './fixtures.js';

export function runTransportConformance(options: ConformanceOptions): void {
  describe(`transport conformance: ${options.name}`, () => {
    const handshakeBody = (target: ConformanceTarget, extra: Record<string, unknown> = {}) => ({
      sdk: { name: 'conformance', version: target.acceptedSdkVersion },
      protocol: '^1.0.0',
      ...extra,
    });

    const session = async (target: ConformanceTarget) => {
      const result = await target.sendRaw('handshake', handshakeBody(target));
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('handshake failed');
      return handshakeResponseSchema.parse(result.value);
    };

    describe('handshake', () => {
      it('negotiates protocol, runtime and capabilities', async () => {
        const target = await options.create();
        const res = await session(target);
        expect(res.protocolVersion.startsWith('1.')).toBe(true);
        expect(['local-runner', 'hosted']).toContain(res.runtime.kind);
        expect(
          res.capabilities.capabilities.some((c) => c.id === target.availableCapability.id),
        ).toBe(true);
      });

      it('rejects an unsatisfiable protocol range with UNSUPPORTED_PROTOCOL', async () => {
        const target = await options.create();
        const res = await target.sendRaw(
          'handshake',
          handshakeBody(target, { protocol: '^2.0.0' }),
        );
        expectError(res, 'UNSUPPORTED_PROTOCOL');
        if (!res.ok) expect(res.error.details).toMatchObject({ reason: 'protocol' });
      });

      it('rejects an SDK version outside the accepted range', async () => {
        const target = await options.create();
        const res = await target.sendRaw(
          'handshake',
          handshakeBody(target, { sdk: { name: 'conformance', version: '99.0.0' } }),
        );
        expectError(res, 'UNSUPPORTED_PROTOCOL');
        if (!res.ok) {
          expect(res.error.details).toMatchObject({
            reason: 'sdk',
            sdkVersion: '99.0.0',
            acceptedSdkRange: expect.any(String),
          });
        }
      });

      it('fails required-but-missing capabilities with CAPABILITY_UNAVAILABLE', async () => {
        const target = await options.create();
        const res = await target.sendRaw(
          'handshake',
          handshakeBody(target, { requiredCapabilities: [{ id: 'does-not-exist', range: '*' }] }),
        );
        expectError(res, 'CAPABILITY_UNAVAILABLE');
      });

      it.each(MALFORMED)(
        'rejects malformed payload (%s) without crashing',
        async (_name, payload) => {
          const target = await options.create();
          expectError(await target.sendRaw('handshake', payload), 'INVALID_REQUEST');
        },
      );

      it.each([
        ['unknown field', { unexpected: true }],
        ['invalid sdk version', { sdk: { name: 'x', version: 'not-semver' } }],
        ['invalid protocol range', { protocol: '^^^' }],
        [
          'oversized capability list',
          { requiredCapabilities: Array.from({ length: 65 }, () => ({ id: 'a', range: '*' })) },
        ],
      ])('rejects handshake with %s', async (_name, extra) => {
        const target = await options.create();
        expectError(
          await target.sendRaw('handshake', handshakeBody(target, extra)),
          'INVALID_REQUEST',
        );
      });
    });

    describe('invoke', () => {
      const invokeBody = async (
        target: ConformanceTarget,
        overrides: Record<string, unknown> = {},
      ) => {
        const s = await session(target);
        return {
          protocolVersion: s.protocolVersion,
          correlationId: newId('cor'),
          target: { kind: 'function', id: target.echoFunctionId },
          input: { hello: 'world', n: [1, 2, 3] },
          ...overrides,
        };
      };

      it('round-trips input and preserves the correlation ID', async () => {
        const target = await options.create();
        const body = await invokeBody(target);
        const res = await target.sendRaw('invoke', body);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        const parsed = invocationResponseSchema.parse(res.value);
        expect(parsed.correlationId).toBe(body.correlationId);
        expect(parsed.output).toEqual(body.input);
      });

      it('returns NOT_FOUND for unknown functions', async () => {
        const target = await options.create();
        const body = await invokeBody(target, { target: { kind: 'function', id: 'nobody.home' } });
        expectError(await target.sendRaw('invoke', body), 'NOT_FOUND');
      });

      it('rejects an unsupported protocol version', async () => {
        const target = await options.create();
        const body = await invokeBody(target, { protocolVersion: '9.0.0' });
        expectError(await target.sendRaw('invoke', body), 'UNSUPPORTED_PROTOCOL');
      });

      it.each(MALFORMED)('rejects malformed payload (%s)', async (_name, payload) => {
        const target = await options.create();
        expectError(await target.sendRaw('invoke', payload), 'INVALID_REQUEST');
      });

      it.each([
        ['smuggled caller scope', { scope: { actor: { kind: 'system' } } }],
        ['smuggled actor', { actor: { kind: 'system' } }],
        ['path-like function ID', { target: { kind: 'function', id: '../../etc/passwd' } }],
        ['non-function target kind', { target: { kind: 'sql', id: 'select 1' } }],
        [
          'invalid version range',
          { target: { kind: 'function', id: 'fixture.echo', version: '^^' } },
        ],
        ['zero deadline', { deadlineMs: 0 }],
        ['excessive deadline', { deadlineMs: 24 * 60 * 60 * 1000 }],
        ['fractional deadline', { deadlineMs: 1.5 }],
        ['invalid correlation ID', { correlationId: 'not an id' }],
        ['invalid idempotency key', { idempotencyKey: 'has spaces' }],
      ])('rejects %s', async (_name, overrides) => {
        const target = await options.create();
        const res = await target.sendRaw('invoke', await invokeBody(target, overrides));
        expectError(res, 'INVALID_REQUEST');
      });

      it('rejects missing input', async () => {
        const target = await options.create();
        const body = (await invokeBody(target)) as Record<string, unknown>;
        delete body['input'];
        expectError(await target.sendRaw('invoke', body), 'INVALID_REQUEST');
      });
    });

    describe('capabilities', () => {
      it('returns a schema-valid discovery document', async () => {
        const target = await options.create();
        const res = await target.sendRaw('capabilities', undefined);
        expect(res.ok).toBe(true);
        if (res.ok) {
          const parsed = capabilityDiscoverySchema.parse(res.value);
          expect(parsed.capabilities.some((c) => c.id === target.availableCapability.id)).toBe(
            true,
          );
        }
      });
    });
  });
}
