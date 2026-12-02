import { z } from 'zod';

/**
 * Portable authorized-catalog document shapes (Phase 15.03).
 * Generated from shared IR; never includes private source or secrets.
 */

export const catalogSideEffectSchema = z.enum([
  'none',
  'read',
  'write',
  'invoke',
  'emit',
  'unknown',
]);
export type CatalogSideEffect = z.infer<typeof catalogSideEffectSchema>;

export const catalogFunctionEntrySchema = z
  .object({
    id: z.string().min(1),
    version: z.string().min(1),
    appId: z.string().min(1).optional(),
    inputDigest: z.string().optional(),
    outputDigest: z.string().optional(),
    inputSchema: z.record(z.string(), z.unknown()).optional(),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
    errors: z.array(z.unknown()).optional(),
    requires: z.array(z.unknown()).optional(),
    /** Human-readable semantics derived from contracts (not private source). */
    semantics: z.string().max(2000).optional(),
    sideEffects: z.array(catalogSideEffectSchema).max(16).optional(),
    exampleCall: z
      .object({
        input: z.unknown(),
        notes: z.string().max(1000).optional(),
      })
      .strict()
      .optional(),
  })
  .passthrough();

export type CatalogFunctionEntry = z.infer<typeof catalogFunctionEntrySchema>;

export const catalogUiSlotEntrySchema = z
  .object({
    extensionId: z.string().min(1),
    appId: z.string().min(1).optional(),
    interfaceId: z.string().optional(),
    slotId: z.string().optional(),
    /** Declared slot context keys / surface contract (no private UI source). */
    slotContext: z.record(z.string(), z.unknown()).optional(),
    semantics: z.string().max(2000).optional(),
  })
  .passthrough();

export type CatalogUiSlotEntry = z.infer<typeof catalogUiSlotEntrySchema>;

export const catalogSchemaEntrySchema = z
  .object({
    id: z.string().min(1),
    version: z.string().min(1),
    digest: z.string().optional(),
    status: z.string().optional(),
    definition: z.unknown().optional(),
    semantics: z.string().max(2000).optional(),
  })
  .passthrough();

export type CatalogSchemaEntry = z.infer<typeof catalogSchemaEntrySchema>;

export const catalogEventEntrySchema = z
  .object({
    id: z.string().min(1),
    version: z.string().min(1),
    appId: z.string().min(1).optional(),
    semantics: z.string().max(2000).optional(),
    sideEffects: z.array(catalogSideEffectSchema).max(16).optional(),
    examplePayload: z.unknown().optional(),
  })
  .passthrough();

export type CatalogEventEntry = z.infer<typeof catalogEventEntrySchema>;

export const authorizedCatalogDocumentSchema = z
  .object({
    kind: z.literal('platform.authorized-catalog'),
    formatVersion: z.literal(1),
    generatedAt: z.string().min(1),
    filtered: z.boolean(),
    subject: z.unknown().nullable().optional(),
    fingerprint: z.string().optional(),
    runtime: z
      .object({
        runner: z.string().optional(),
        sdk: z.string().optional(),
        acceptedSdkRange: z.string().optional(),
        protocol: z.array(z.string()).optional(),
        capabilities: z.array(z.record(z.string(), z.unknown())).optional(),
      })
      .passthrough(),
    schemas: z.array(catalogSchemaEntrySchema),
    functions: z.array(catalogFunctionEntrySchema),
    uiSlots: z.array(catalogUiSlotEntrySchema),
    events: z.array(catalogEventEntrySchema),
    apps: z.array(z.record(z.string(), z.unknown())),
    grants: z.array(z.record(z.string(), z.unknown())),
    activeReleaseId: z.string().nullable().optional(),
  })
  .passthrough();

export type AuthorizedCatalogDocument = z.infer<typeof authorizedCatalogDocumentSchema>;
