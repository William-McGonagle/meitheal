/**
 * Local capability registry (Phase 13.01 / 13.07): versions, contracts, modes, grant checks.
 * Unsupported capabilities stay unavailable — never fabricate success.
 */

import {
  CapabilityId,
  toCapabilityDiscovery,
  toCapabilityInspection,
  type CapabilityInspection,
  type LocalCapabilityDefinition,
} from '@meitheal/contracts';
import type { CapabilityRegistryPort } from '@meitheal/core';
import type { RuntimeCapabilityStatus } from '@meitheal/registry';

const SIMULATED = 'Explicit local test adapter; no external delivery or charges';

export const LOCAL_CAPABILITY_CATALOG: readonly LocalCapabilityDefinition[] = [
  {
    id: 'identity.local',
    version: '1.0.0',
    status: 'available',
    modes: ['session', 'token'],
    contracts: { input: 'identity.session', output: 'identity.actor' },
    grantChecks: ['workspace/users:read'],
  },
  {
    id: 'databases',
    version: '1.0.0',
    status: 'available',
    modes: ['cli', 'shell'],
    contracts: { input: 'databases.alias', output: 'databases.handle' },
  },
  {
    id: 'schemas',
    version: '1.0.0',
    status: 'available',
    modes: ['cli', 'shell'],
  },
  {
    id: 'apps',
    version: '1.0.0',
    status: 'available',
    modes: ['cli', 'shell', 'ctx'],
    grantChecks: ['function/*:invoke'],
  },
  {
    id: 'functions',
    version: '1.0.0',
    status: 'available',
    modes: ['rpc', 'cli', 'shell'],
  },
  {
    id: 'ui',
    version: '1.0.0',
    status: 'available',
    modes: ['shell', 'cli'],
  },
  {
    id: 'events',
    version: '1.0.0',
    status: 'available',
    modes: ['rpc', 'cli', 'ctx'],
  },
  {
    id: 'data',
    version: '1.0.0',
    status: 'available',
    modes: ['ctx', 'shell'],
    contracts: { input: 'query.ast', output: 'query.result' },
  },
  {
    id: 'db',
    version: '1.0.0',
    status: 'available',
    modes: ['ctx'],
    contracts: { input: 'query.ast', output: 'query.result' },
    grantChecks: ['db/*:read', 'db/*:write'],
  },
  {
    id: 'auth',
    version: '1.0.0',
    status: 'available',
    modes: ['ctx'],
    contracts: { output: 'auth.summary' },
  },
  {
    id: 'config',
    version: '1.0.0',
    status: 'available',
    modes: ['ctx', 'cli', 'shell'],
    contracts: { input: 'config.key', output: 'config.value' },
  },
  {
    id: 'log',
    version: '1.0.0',
    status: 'available',
    modes: ['ctx'],
  },
  {
    id: 'users',
    version: '1.0.0',
    status: 'available',
    modes: ['ctx'],
    contracts: { output: 'users.projection' },
    grantChecks: ['workspace/users:read'],
  },
  {
    id: 'permissions',
    version: '1.0.0',
    status: 'available',
    modes: ['ctx'],
    contracts: { output: 'permissions.list' },
  },
  {
    id: 'storage',
    version: '1.0.0',
    status: 'available',
    modes: ['ctx', 'stream'],
    contracts: { input: 'storage.put', output: 'storage.object' },
    grantChecks: ['storage/*:read', 'storage/*:write'],
  },
  {
    id: 'files',
    version: '1.0.0',
    status: 'available',
    modes: ['ctx', 'stream'],
    contracts: { input: 'storage.put', output: 'storage.object' },
  },
  {
    id: 'cache',
    version: '1.0.0',
    status: 'available',
    modes: ['ctx'],
    contracts: { input: 'cache.entry', output: 'cache.value' },
  },
  {
    id: 'notifications',
    version: '1.0.0',
    status: 'available',
    modes: ['ctx', 'shell'],
  },
  {
    id: 'realtime',
    version: '1.0.0',
    status: 'available',
    modes: ['sse'],
    contracts: { input: 'realtime.publish', output: 'realtime.ack' },
  },
  {
    id: 'email',
    version: '1.0.0',
    status: 'simulated',
    modes: ['fixture'],
    reason: SIMULATED,
    contracts: { input: 'email.send', output: 'email.simulated' },
  },
  {
    id: 'ai',
    version: '1.0.0',
    status: 'simulated',
    modes: ['fixture'],
    reason: SIMULATED,
    contracts: { input: 'ai.generate', output: 'ai.simulated' },
  },
  {
    id: 'http',
    version: '1.0.0',
    status: 'simulated',
    modes: ['fixture'],
    reason: SIMULATED,
    contracts: { input: 'http.request', output: 'http.simulated' },
  },
  {
    id: 'http-outbound',
    version: '1.0.0',
    status: 'simulated',
    modes: ['fixture'],
    reason: SIMULATED,
  },
  {
    id: 'connections',
    version: '1.0.0',
    status: 'simulated',
    modes: ['fixture'],
    reason: SIMULATED,
  },
  {
    id: 'interfaces',
    version: '1.0.0',
    status: 'available',
    modes: ['shell', 'cli'],
    grantChecks: ['workspace/interfaces:read'],
  },
  {
    id: 'workflows',
    version: '1.0.0',
    status: 'available',
    modes: ['rpc', 'cli', 'shell', 'ctx'],
    grantChecks: ['workspace/workflows:read', 'workspace/workflows:admin'],
  },
];

export const LOCAL_SERVICE_FIXTURES: CapabilityInspection['fixtures'] = [
  {
    capability: CapabilityId.parse('email'),
    fixtureId: 'email.local.mock',
    simulated: true,
    description: 'Records send attempts; delivers nothing',
  },
  {
    capability: CapabilityId.parse('ai'),
    fixtureId: 'ai.local.mock',
    simulated: true,
    description: 'Returns canned text; incurs no charges',
  },
  {
    capability: CapabilityId.parse('http'),
    fixtureId: 'http.local.mock',
    simulated: true,
    description: 'Default-deny outbound; only fixture URLs respond',
  },
  {
    capability: CapabilityId.parse('connections'),
    fixtureId: 'connections.local.mock',
    simulated: true,
    description: 'Fixture connection registry only',
  },
  {
    capability: CapabilityId.parse('http'),
    fixtureId: 'webhooks.local.mock',
    simulated: true,
    description: 'Webhook delivery is simulated; nothing is POSTed',
  },
];

export function createLocalCapabilityRegistry(
  overrides: Array<Record<string, unknown>> = [],
): CapabilityRegistryPort {
  const byId = new Map(LOCAL_CAPABILITY_CATALOG.map((c) => [c.id, c]));
  for (const o of overrides) {
    const id = typeof o['id'] === 'string' ? o['id'] : undefined;
    if (!id) continue;
    const existing = byId.get(id);
    const next: LocalCapabilityDefinition = {
      id,
      version: typeof o['version'] === 'string' ? o['version'] : (existing?.version ?? '1.0.0'),
      status:
        o['status'] === 'available' || o['status'] === 'simulated' || o['status'] === 'unavailable'
          ? o['status']
          : (existing?.status ?? 'unavailable'),
    };
    const modes = Array.isArray(o['modes'])
      ? o['modes'].filter((m): m is string => typeof m === 'string')
      : existing?.modes;
    if (modes !== undefined) (next as { modes?: readonly string[] }).modes = modes;
    const reason = typeof o['reason'] === 'string' ? o['reason'] : existing?.reason;
    if (reason !== undefined) (next as { reason?: string }).reason = reason;
    if (existing?.contracts !== undefined) {
      (next as { contracts?: LocalCapabilityDefinition['contracts'] }).contracts =
        existing.contracts;
    }
    if (existing?.grantChecks !== undefined) {
      (next as { grantChecks?: readonly string[] }).grantChecks = existing.grantChecks;
    }
    byId.set(id, next);
  }
  const discovery = toCapabilityDiscovery([...byId.values()]);
  return { discover: async () => discovery };
}

export function inspectLocalCapabilities(): CapabilityInspection {
  return toCapabilityInspection(LOCAL_CAPABILITY_CATALOG, LOCAL_SERVICE_FIXTURES);
}

/** Install-time workspace capability list (manifest ids). */
export function installRuntimeCapabilities(): readonly RuntimeCapabilityStatus[] {
  const wanted = new Set([
    'db',
    'auth',
    'config',
    'log',
    'apps',
    'events',
    'files',
    'storage',
    'cache',
    'realtime',
    'notifications',
    'users',
    'permissions',
    'email',
    'ai',
    'http',
    'http-outbound',
    'connections',
    'identity.local',
    'databases',
    'schemas',
    'ui',
    'workflows',
  ]);
  return LOCAL_CAPABILITY_CATALOG.filter((c) => wanted.has(c.id)).map((c) => ({
    id: c.id,
    status: c.status,
    protocolVersion: c.version,
  }));
}
