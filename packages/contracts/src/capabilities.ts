import { z } from 'zod';
import { capabilityUnavailable } from './errors.js';
import { CapabilityId } from './ids.js';
import { satisfies, semverSchema } from './semver.js';

/**
 * - available:   real implementation in this runtime.
 * - simulated:   explicit test adapter. Results are labelled simulated; nothing external happens.
 * - unavailable: not implemented by this runtime. Calls fail with CAPABILITY_UNAVAILABLE.
 */
export const capabilityStatusSchema = z.enum(['available', 'simulated', 'unavailable']);
export type CapabilityStatus = z.infer<typeof capabilityStatusSchema>;

export const capabilityDescriptorSchema = z.object({
  id: CapabilityId,
  version: semverSchema,
  status: capabilityStatusSchema,
  /** Supported modes, e.g. ["stream"]. Free-form lowercase identifiers. */
  modes: z
    .array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/))
    .max(32)
    .default([]),
  /** Human-readable explanation, required for unavailable/simulated capabilities. */
  reason: z.string().max(500).optional(),
});
export type CapabilityDescriptor = z.infer<typeof capabilityDescriptorSchema>;

export const capabilityDiscoverySchema = z.object({
  capabilities: z.array(capabilityDescriptorSchema).max(256),
});
export type CapabilityDiscovery = z.infer<typeof capabilityDiscoverySchema>;

/**
 * Find a usable capability satisfying `range`. `simulated` counts as usable only when the caller opts in,
 * so production-looking code paths never silently run against fixtures.
 */
export function findCapability(
  discovery: CapabilityDiscovery,
  id: string,
  range = '*',
  options: { allowSimulated?: boolean } = {},
): CapabilityDescriptor | undefined {
  return discovery.capabilities.find(
    (c) =>
      c.id === id &&
      satisfies(c.version, range) &&
      (c.status === 'available' || (options.allowSimulated === true && c.status === 'simulated')),
  );
}

/** Throws CAPABILITY_UNAVAILABLE rather than fabricating success. */
export function requireCapability(
  discovery: CapabilityDiscovery,
  id: string,
  range = '*',
  options: { allowSimulated?: boolean } = {},
): CapabilityDescriptor {
  const found = findCapability(discovery, id, range, options);
  if (found) return found;
  const listed = discovery.capabilities.find((c) => c.id === id);
  throw capabilityUnavailable(
    id,
    listed
      ? (listed.reason ??
          `status is ${listed.status}, requested ${range}, offered ${listed.version}`)
      : 'not offered by this runtime',
  );
}
