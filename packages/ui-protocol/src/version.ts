import {
  PlatformError,
  compareVersions,
  isValidVersion,
  parseRange,
  satisfies,
  semverSchema,
} from '@meitheal/contracts';
import type { z } from 'zod';

/**
 * Current UI protocol wire version.
 * Additive component/prop/patch-op additions are a MINOR bump (1.0.0 → 1.1.0).
 * Breaking removals or semantic changes require a MAJOR bump and adapters.
 */
export const UI_PROTOCOL_VERSION = '1.2.0';

/**
 * Versions this package can speak (server/host side).
 * Includes prior MINOR lines so old-version messages remain accepted.
 */
export const SUPPORTED_UI_PROTOCOL_VERSIONS = ['1.0.0', '1.1.0', '1.2.0'] as const;

/** Range clients should advertise when they speak this package. */
export const CLIENT_UI_PROTOCOL_RANGE = '^1.0.0';

export const uiProtocolVersionSchema = semverSchema;
export type UiProtocolVersion = z.infer<typeof uiProtocolVersionSchema>;

export interface UiProtocolNegotiationRequest {
  /** Semver range of UI protocol versions the peer can speak. */
  protocol: string;
}

export interface UiProtocolServerInfo {
  protocolVersions: readonly string[];
}

/**
 * Choose the highest mutually supported UI protocol version (npm semver rules via contracts).
 * Throws UNSUPPORTED_PROTOCOL when no overlap exists.
 */
export function negotiateUiProtocol(
  request: UiProtocolNegotiationRequest,
  server: UiProtocolServerInfo = { protocolVersions: SUPPORTED_UI_PROTOCOL_VERSIONS },
): { protocolVersion: string } {
  if (typeof request.protocol !== 'string' || !request.protocol) {
    throw new PlatformError('UNSUPPORTED_PROTOCOL', 'UI protocol range missing', {
      details: { reason: 'protocol' },
    });
  }
  const range = parseRange(request.protocol);
  const mutual = server.protocolVersions
    .filter((v) => isValidVersion(v) && satisfies(v, range))
    .sort((a, b) => compareVersions(b, a))[0];
  if (mutual === undefined) {
    throw new PlatformError('UNSUPPORTED_PROTOCOL', 'No mutually supported UI protocol version', {
      details: {
        reason: 'ui-protocol',
        clientRange: request.protocol,
        serverSupported: [...server.protocolVersions],
      },
    });
  }
  return { protocolVersion: mutual };
}
