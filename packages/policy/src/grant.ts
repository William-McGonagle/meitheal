import { wireTimestampSchema } from '@meitheal/contracts';
import { z } from 'zod';
import { fieldIdSchema, nullableRowPredicateSchema, type RowPredicate } from './predicate.js';
import { operationsSchema, type Operation } from './operations.js';
import { resourcePatternSchema } from './resource.js';

/**
 * Grant subject kinds mirror the control-DB `grants.subject_kind` CHECK constraint.
 */
export const SUBJECT_KINDS = ['role', 'user', 'installation', 'service'] as const;
export type SubjectKind = (typeof SUBJECT_KINDS)[number];

export const grantSubjectSchema = z
  .object({
    kind: z.enum(SUBJECT_KINDS),
    /** Opaque subject id (role name/id, user id, installation id, or service id). */
    id: z.string().min(1).max(128),
  })
  .strict();
export type GrantSubject = z.infer<typeof grantSubjectSchema>;

/**
 * Fields: `null` = all fields of the resource; otherwise an explicit allow-list
 * of stable field IDs.
 */
export const grantFieldsSchema = z.array(fieldIdSchema).min(1).max(512).nullable();

/**
 * Grant model aligned with control-DB `grants`, plus optional `expiresAt`
 * for time-bounded grants (not stored in the v1 control table but supported
 * by the portable evaluator).
 */
export const grantSchema = z
  .object({
    id: z.string().min(1).max(128),
    subject: grantSubjectSchema,
    resource: resourcePatternSchema,
    operations: operationsSchema,
    fields: grantFieldsSchema,
    rowPredicate: nullableRowPredicateSchema,
    createdAt: wireTimestampSchema,
    createdBy: z.string().min(1).max(128),
    revokedAt: wireTimestampSchema.nullable(),
    expiresAt: wireTimestampSchema.optional(),
  })
  .strict();
export type Grant = z.infer<typeof grantSchema>;

export type FieldSet = 'all' | readonly string[];

/**
 * A grant is live iff it is not revoked and not expired at `now`.
 * Revocation is a timestamp effective immediately (`revokedAt <= now`).
 * Expiry is similarly closed at `expiresAt <= now`.
 */
export function isGrantLive(grant: Grant, now: string): boolean {
  if (grant.revokedAt !== null && grant.revokedAt <= now) return false;
  if (grant.expiresAt !== undefined && grant.expiresAt <= now) return false;
  return true;
}

export interface ParsedGrantBatch {
  readonly live: readonly Grant[];
  readonly diagnostics: readonly GrantDiagnostic[];
}

export interface GrantDiagnostic {
  readonly grantId: string | undefined;
  readonly message: string;
}

/**
 * Parse a grant list fail-closed: malformed entries are ignored and reported.
 * Never throw; never widen access from a bad grant.
 */
export function parseGrants(raw: readonly unknown[]): ParsedGrantBatch {
  const live: Grant[] = [];
  const diagnostics: GrantDiagnostic[] = [];
  for (const entry of raw) {
    const result = grantSchema.safeParse(entry);
    if (!result.success) {
      const id =
        entry !== null &&
        typeof entry === 'object' &&
        'id' in entry &&
        typeof (entry as { id: unknown }).id === 'string'
          ? (entry as { id: string }).id
          : undefined;
      diagnostics.push({
        grantId: id,
        message: `malformed grant ignored: ${result.error.issues.map((i) => i.message).join('; ')}`,
      });
      continue;
    }
    live.push(result.data);
  }
  return { live, diagnostics };
}

/** Effective permission contribution of a single live grant (already matched). */
export interface GrantEffect {
  readonly grantId: string;
  readonly operations: readonly Operation[];
  readonly fields: FieldSet;
  readonly rowFilter: RowPredicate | null;
}
