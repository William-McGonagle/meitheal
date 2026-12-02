import { z } from 'zod';
import {
  capabilityDescriptorSchema,
  type CapabilityDescriptor,
  type CapabilityDiscovery,
  type CapabilityStatus,
} from './capabilities.js';
import { CapabilityId } from './ids.js';
import { semverSchema } from './semver.js';

/**
 * Portable capability catalog entry (Phase 13.01 / 13.07).
 * Input/output contracts are opaque digests or schema ids — never runtime code.
 */
export const capabilityContractRefSchema = z
  .object({
    input: z.string().min(1).max(256).optional(),
    output: z.string().min(1).max(256).optional(),
  })
  .strict();

export type CapabilityContractRef = z.infer<typeof capabilityContractRefSchema>;

export const capabilityRegistryEntrySchema = capabilityDescriptorSchema
  .extend({
    /** Opaque contract refs (digests / schema ids). */
    contracts: capabilityContractRefSchema.optional(),
    /** Resource patterns this capability may require grants for (informational). */
    grantChecks: z.array(z.string().min(1).max(256)).max(64).optional(),
  })
  .superRefine((v, ctx) => {
    if ((v.status === 'unavailable' || v.status === 'simulated') && !v.reason) {
      ctx.addIssue({
        code: 'custom',
        message: 'reason is required when status is unavailable or simulated',
        path: ['reason'],
      });
    }
  });

export type CapabilityRegistryEntry = z.infer<typeof capabilityRegistryEntrySchema>;

export const capabilityInspectionSchema = z.object({
  capabilities: z.array(capabilityRegistryEntrySchema).max(256),
  fixtures: z
    .array(
      z
        .object({
          capability: CapabilityId,
          fixtureId: z.string().min(1).max(128),
          simulated: z.literal(true),
          description: z.string().max(500).optional(),
        })
        .strict(),
    )
    .max(64)
    .default([]),
});

export type CapabilityInspection = z.infer<typeof capabilityInspectionSchema>;

export interface LocalCapabilityDefinition {
  readonly id: string;
  readonly version: string;
  readonly status: CapabilityStatus;
  readonly modes?: readonly string[];
  readonly reason?: string;
  readonly contracts?: CapabilityContractRef;
  readonly grantChecks?: readonly string[];
}

/** Build a discovery payload from registry entries (strips inspection-only fields for handshake). */
export function toCapabilityDiscovery(
  entries: readonly LocalCapabilityDefinition[],
): CapabilityDiscovery {
  return {
    capabilities: entries.map((e) => {
      const base: CapabilityDescriptor = {
        id: CapabilityId.parse(e.id),
        version: semverSchema.parse(e.version),
        status: e.status,
        modes: [...(e.modes ?? [])],
      };
      if (e.reason !== undefined) {
        return { ...base, reason: e.reason };
      }
      return base;
    }),
  };
}

export function toCapabilityInspection(
  entries: readonly LocalCapabilityDefinition[],
  fixtures: CapabilityInspection['fixtures'] = [],
): CapabilityInspection {
  return capabilityInspectionSchema.parse({
    capabilities: entries.map((e) => ({
      id: e.id,
      version: e.version,
      status: e.status,
      modes: [...(e.modes ?? [])],
      ...(e.reason !== undefined ? { reason: e.reason } : {}),
      ...(e.contracts !== undefined ? { contracts: e.contracts } : {}),
      ...(e.grantChecks !== undefined ? { grantChecks: [...e.grantChecks] } : {}),
    })),
    fixtures,
  });
}
