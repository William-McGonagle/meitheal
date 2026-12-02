import { describe, expect, it } from 'vitest';
import {
  PlatformError,
  handshakeRequestSchema,
  negotiateProtocol,
  type ServerInfo,
} from '../src/index.js';

const server: ServerInfo = {
  runtime: { kind: 'local-runner', version: '0.0.0' },
  protocolVersions: ['1.0.0'],
  sdkRange: '^0.0.0',
};

function hello(sdkVersion: string, protocol: string) {
  return handshakeRequestSchema.parse({
    sdk: { name: '@meitheal/sdk', version: sdkVersion },
    protocol,
  });
}

describe('negotiateProtocol (17.05 SDK compatibility ranges)', () => {
  it('accepts an SDK version inside the runner pin range', () => {
    expect(negotiateProtocol(hello('0.0.0', '^1.0.0'), server)).toEqual({
      protocolVersion: '1.0.0',
    });
  });

  it('rejects an incompatible SDK with structured UNSUPPORTED_PROTOCOL details', () => {
    try {
      negotiateProtocol(hello('1.2.3', '^1.0.0'), server);
      throw new Error('expected negotiateProtocol to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(PlatformError);
      const err = error as PlatformError;
      expect(err.code).toBe('UNSUPPORTED_PROTOCOL');
      expect(err.details).toEqual({
        reason: 'sdk',
        sdkVersion: '1.2.3',
        acceptedSdkRange: '^0.0.0',
      });
    }
  });

  it('rejects a non-overlapping protocol range with reason protocol', () => {
    try {
      negotiateProtocol(hello('0.0.0', '^9.0.0'), server);
      throw new Error('expected negotiateProtocol to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(PlatformError);
      const err = error as PlatformError;
      expect(err.code).toBe('UNSUPPORTED_PROTOCOL');
      expect(err.details).toMatchObject({ reason: 'protocol' });
    }
  });
});
