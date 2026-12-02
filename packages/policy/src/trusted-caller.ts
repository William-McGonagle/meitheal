import {
  InstallationId,
  ServicePrincipalId,
  UserId,
  callerScopeSchema,
  type CallerScope,
} from '@meitheal/contracts';
import { z } from 'zod';

/**
 * Runtime brand proving a caller was constructed via {@link createTrustedCaller}
 * or {@link trustedCallerFromScope}. Request payloads never carry this symbol.
 */
export const TRUSTED_CALLER: unique symbol = Symbol('@meitheal/policy/TrustedCaller');

/**
 * Identity derived at the trusted gateway / session boundary.
 *
 * Composition rules applied by `evaluate`:
 * - user only → union of that user's grants and grants for each role name
 * - installation only → installation grants
 * - service only → service grants
 * - user + installation and/or service → INTERSECTION of the user(+roles)
 *   permission set with each delegated principal's grants
 *
 * Role names are supplied by the trusted caller (from role_assignments), never
 * from app input.
 */
export type TrustedCaller = {
  readonly [TRUSTED_CALLER]: true;
  readonly roleNames: readonly string[];
  readonly userId?: UserId;
  readonly installationId?: InstallationId;
  readonly serviceId?: ServicePrincipalId;
};

const trustedCallerInputSchema = z
  .object({
    userId: UserId.optional(),
    roleNames: z.array(z.string().min(1).max(64)).max(32).default([]),
    installationId: InstallationId.optional(),
    serviceId: ServicePrincipalId.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.userId === undefined && v.installationId === undefined && v.serviceId === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'TrustedCaller requires at least one of userId, installationId, serviceId',
      });
    }
    if (v.userId === undefined && v.roleNames.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'roleNames require a userId',
      });
    }
  });

export type TrustedCallerInput = z.input<typeof trustedCallerInputSchema>;

/**
 * Construct a TrustedCaller from trusted-boundary inputs only.
 * Do not pass request payload fields into this function.
 */
export function createTrustedCaller(input: TrustedCallerInput): TrustedCaller {
  const parsed = trustedCallerInputSchema.parse(input);
  const base = {
    [TRUSTED_CALLER]: true as const,
    roleNames: Object.freeze([...parsed.roleNames]) as readonly string[],
  };
  const withUser = parsed.userId === undefined ? base : { ...base, userId: parsed.userId };
  const withInstall =
    parsed.installationId === undefined
      ? withUser
      : { ...withUser, installationId: parsed.installationId };
  const withService =
    parsed.serviceId === undefined ? withInstall : { ...withInstall, serviceId: parsed.serviceId };
  return Object.freeze(withService);
}

export function isTrustedCaller(value: unknown): value is TrustedCaller {
  return (
    typeof value === 'object' &&
    value !== null &&
    TRUSTED_CALLER in value &&
    (value as TrustedCaller)[TRUSTED_CALLER] === true
  );
}

export interface TrustedCallerFromScopeOptions {
  /**
   * Role names resolved by the trusted boundary for the user actor.
   * Required when scope.actor.kind === 'user' if role grants should apply.
   */
  readonly roleNames?: readonly string[];
}

/**
 * Map a contracts `CallerScope` (already derived at the trusted boundary) into
 * a TrustedCaller. Role names are not on CallerScope — pass them explicitly.
 *
 * System actors cannot be mapped without explicit principals (throws).
 */
export function trustedCallerFromScope(
  scope: CallerScope,
  options: TrustedCallerFromScopeOptions = {},
): TrustedCaller {
  // Re-validate so accidental untrusted objects are rejected.
  const parsed = callerScopeSchema.parse(scope);
  const roleNames = options.roleNames ? [...options.roleNames] : [];

  if (parsed.actor.kind === 'system') {
    throw new Error('system actor cannot be mapped to TrustedCaller without explicit principals');
  }

  if (parsed.actor.kind === 'user') {
    return createTrustedCaller({
      userId: parsed.actor.id,
      roleNames,
      ...(parsed.installationId !== undefined ? { installationId: parsed.installationId } : {}),
    });
  }

  // service actor
  return createTrustedCaller({
    serviceId: parsed.actor.id,
    roleNames: [],
    ...(parsed.installationId !== undefined ? { installationId: parsed.installationId } : {}),
  });
}
