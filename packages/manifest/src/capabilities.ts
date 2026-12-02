import { CapabilityId } from '@meitheal/contracts';

/**
 * Closed allowlist of runtime capability IDs that apps may declare in `requires`.
 * Unknown ids are rejected at authoring and validation time.
 * Grammar matches {@link CapabilityId} (lowercase dotted slug).
 *
 * Phase 13 adds storage/cache/realtime/email/ai/http/connections/users/permissions/notifications.
 * Legacy aliases: `files` → storage surface, `http-outbound` → http fixture surface.
 */
export const KNOWN_CAPABILITY_IDS = [
  'db',
  'auth',
  'config',
  'log',
  'apps',
  'files',
  'storage',
  'http-outbound',
  'http',
  'workflows',
  'events',
  'ui',
  'cache',
  'realtime',
  'email',
  'ai',
  'connections',
  'users',
  'permissions',
  'notifications',
] as const;

export type KnownCapabilityId = (typeof KNOWN_CAPABILITY_IDS)[number];

const KNOWN = new Set<string>(KNOWN_CAPABILITY_IDS);

export function isKnownCapabilityId(id: string): id is KnownCapabilityId {
  return KNOWN.has(id);
}

export function assertKnownCapabilityId(id: string, path: string): KnownCapabilityId {
  const parsed = CapabilityId.safeParse(id);
  if (!parsed.success) {
    throw new Error(`invalid capability id "${id}" at ${path}`);
  }
  if (!isKnownCapabilityId(parsed.data)) {
    throw new Error(`unknown capability id "${id}" at ${path}`);
  }
  return parsed.data;
}

export interface CapabilityRequirement {
  /** Known capability id from {@link KNOWN_CAPABILITY_IDS}. */
  readonly id: KnownCapabilityId;
  /**
   * Minimum wire protocol version required for this capability, when applicable.
   * Strict semver (exact version), not a range.
   */
  readonly minProtocol?: string;
  /**
   * When true, install continues if the runtime cannot provide the capability;
   * plan status remains explicit (missing/unavailable/simulated). Required (default)
   * dependencies block install with CAPABILITY_UNAVAILABLE.
   */
  readonly optional?: boolean;
}

/** Map legacy / synonym ids onto the canonical runtime surface used by ctx.* */
export function canonicalCapabilityId(id: string): string {
  if (id === 'files') return 'storage';
  if (id === 'http-outbound') return 'http';
  return id;
}
