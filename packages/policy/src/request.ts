import { z } from 'zod';
import { operationSchema } from './operations.js';
import { fieldIdSchema, type RowPredicate } from './predicate.js';
import { resourceIdSchema } from './resource.js';

/**
 * Access request from application / transport input.
 *
 * Intentionally omits all identity fields. Identity is supplied separately as
 * a {@link TrustedCaller} constructed at the trusted boundary. Extra keys
 * (including forged `userId` / `installationId` / `actor`) are rejected by
 * `.strict()`.
 */
export const accessRequestSchema = z
  .object({
    resource: resourceIdSchema,
    operation: operationSchema,
    /** Optional field projection the caller wants; authorization may strip or reject. */
    fields: z.array(fieldIdSchema).min(1).max(512).optional(),
  })
  .strict();

export type AccessRequest = z.infer<typeof accessRequestSchema>;

export const decisionReasonSchema = z.string().min(1).max(512);

/**
 * Policy decision. Default deny: `allow` is false unless a live matching grant
 * set authorizes the operation under principal composition rules.
 */
export const decisionSchema = z
  .object({
    allow: z.boolean(),
    /**
     * Allowed field set. `'all'` means no field restriction.
     * On deny, this is an empty array.
     */
    fields: z.union([z.literal('all'), z.array(fieldIdSchema)]),
    /**
     * Combined row filter AST for a later SQL compiler, or null when unrestricted
     * (or when denied). Does not generate SQL.
     */
    rowFilter: z.unknown().nullable(),
    /** Deterministic, lexicographically sorted human-readable reasons. */
    reasons: z.array(decisionReasonSchema),
    /** Deterministic, lexicographically sorted grant ids that contributed. */
    matchedGrantIds: z.array(z.string()),
    /** Fail-closed diagnostics (malformed grants, etc.). Never widens access. */
    diagnostics: z
      .array(
        z
          .object({
            grantId: z.string().optional(),
            message: z.string(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

export type Decision = {
  allow: boolean;
  fields: 'all' | string[];
  rowFilter: RowPredicate | null;
  reasons: string[];
  matchedGrantIds: string[];
  diagnostics?: { grantId?: string; message: string }[];
};
