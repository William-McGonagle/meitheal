import { PlatformError, type ServerInfo } from '@meitheal/contracts';
import type { CapabilityRegistryPort, DispatcherPort } from '@meitheal/core';
import { createLocalCapabilityRegistry } from '../capabilities/capability-catalog.js';

export const RUNNER_VERSION = '0.0.0';
/** SDK versions this runner accepts. Pre-1.0: only the matching 0.0.x line. */
export const ACCEPTED_SDK_RANGE = '^0.0.0';

export const SERVER_INFO: ServerInfo = {
  runtime: { kind: 'local-runner', version: RUNNER_VERSION },
  protocolVersions: ['1.0.0'],
  sdkRange: ACCEPTED_SDK_RANGE,
};

/**
 * Honest capability discovery from the Phase 13 local catalog.
 * Overrides replace matching ids (tests). Unsupported entries stay `unavailable`.
 */
export function createRunnerCapabilities(
  overrides: Array<Record<string, unknown>> = [],
): CapabilityRegistryPort {
  return createLocalCapabilityRegistry(overrides);
}

/**
 * The runner's real dispatcher until apps can be installed (Phase 08/09): no function is registered, so
 * every target resolves to NOT_FOUND. Embedders and tests may supply their own `DispatcherPort`.
 */
export const noInstalledAppsDispatcher: DispatcherPort = {
  async dispatch(envelope) {
    throw new PlatformError('NOT_FOUND', `Function not found: ${envelope.request.target.id}`);
  },
};
