import { PlatformError } from '@meitheal/contracts';
import { describe, expect, it } from 'vitest';
import {
  CLIENT_UI_PROTOCOL_RANGE,
  SUPPORTED_UI_PROTOCOL_VERSIONS,
  UI_PROTOCOL_VERSION,
  negotiateUiProtocol,
} from '../src/index.js';

describe('UI protocol version', () => {
  it('exports semver 1.2.0 with prior minors still supported', () => {
    expect(UI_PROTOCOL_VERSION).toBe('1.2.0');
    expect(SUPPORTED_UI_PROTOCOL_VERSIONS).toContain('1.0.0');
    expect(SUPPORTED_UI_PROTOCOL_VERSIONS).toContain('1.1.0');
    expect(SUPPORTED_UI_PROTOCOL_VERSIONS).toContain('1.2.0');
    expect(CLIENT_UI_PROTOCOL_RANGE).toBe('^1.0.0');
  });

  it('negotiates the highest mutually supported version', () => {
    expect(negotiateUiProtocol({ protocol: '^1.0.0' }).protocolVersion).toBe('1.2.0');
    expect(negotiateUiProtocol({ protocol: '1.0.0' }).protocolVersion).toBe('1.0.0');
    expect(negotiateUiProtocol({ protocol: '1.1.0' }).protocolVersion).toBe('1.1.0');
    expect(negotiateUiProtocol({ protocol: '1.2.0' }).protocolVersion).toBe('1.2.0');
    expect(negotiateUiProtocol({ protocol: '>=1.0.0 <2.0.0' }).protocolVersion).toBe('1.2.0');
  });

  it('accepts clients pinned to the prior minor', () => {
    expect(
      negotiateUiProtocol(
        { protocol: '1.0.0' },
        { protocolVersions: SUPPORTED_UI_PROTOCOL_VERSIONS },
      ).protocolVersion,
    ).toBe('1.0.0');
  });

  it('rejects non-overlapping ranges with UNSUPPORTED_PROTOCOL', () => {
    expect(() => negotiateUiProtocol({ protocol: '^2.0.0' })).toThrow(PlatformError);
    try {
      negotiateUiProtocol({ protocol: '^2.0.0' });
    } catch (e) {
      expect(e).toBeInstanceOf(PlatformError);
      expect((e as PlatformError).code).toBe('UNSUPPORTED_PROTOCOL');
    }
  });

  it('rejects empty protocol range', () => {
    expect(() => negotiateUiProtocol({ protocol: '' })).toThrow(PlatformError);
  });
});
