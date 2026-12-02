import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import { listGrants, type Clock } from '@meitheal/adapter-sqlite';
import type { CallerScope } from '@meitheal/contracts';
import {
  createTrustedCaller,
  evaluate,
  trustedCallerFromScope,
  type Decision,
  type Operation,
  type TrustedCaller,
} from '@meitheal/policy';

/**
 * The single decision point for local authorization. Identity comes from the authenticated session or token
 * (never the request), grants come from the control database, and evaluation is `@meitheal/policy`'s
 * default-deny. Grants are read per decision so a revocation takes effect on the next call (no cache to go stale).
 */

export interface PolicyActor {
  userId: string;
  roles: readonly string[];
}

/** UI-relevant permissions the shell asks about, as "resource:operation". */
export const SHELL_PERMISSION_PROBES: ReadonlyArray<{ resource: string; operation: Operation }> = [
  { resource: 'workspace', operation: 'read' },
  { resource: 'workspace/logs', operation: 'read' },
  { resource: 'workspace/users', operation: 'read' },
  { resource: 'workspace/databases', operation: 'read' },
  { resource: 'workspace/schemas', operation: 'read' },
  { resource: 'workspace/apps', operation: 'read' },
  { resource: 'workspace/releases', operation: 'read' },
  { resource: 'workspace/functions', operation: 'read' },
  { resource: 'workspace/interfaces', operation: 'read' },
  { resource: 'workspace/workflows', operation: 'read' },
];

export interface PolicyService {
  decide(actor: PolicyActor, resource: string, operation: Operation): Decision;
  /** Decide for an already-derived caller scope (tokens, installations). System actors are denied. */
  decideScope(
    scope: CallerScope,
    roles: readonly string[],
    resource: string,
    operation: Operation,
  ): Decision;
  /** Throws PERMISSION_DENIED (without revealing why) unless the actor is allowed. */
  require(actor: PolicyActor, resource: string, operation: Operation): Decision;
  permissionsFor(actor: PolicyActor): string[];
}

export function createPolicyService(options: { db: DatabaseSync; clock?: Clock }): PolicyService {
  const now = () => (options.clock ? options.clock.now() : new Date()).toISOString();

  function run(caller: TrustedCaller, resource: string, operation: Operation): Decision {
    return evaluate({
      caller,
      request: { resource, operation },
      grants: listGrants(options.db),
      now: now(),
    });
  }

  function decide(actor: PolicyActor, resource: string, operation: Operation): Decision {
    const caller = createTrustedCaller({
      userId: actor.userId as never,
      roleNames: [...actor.roles],
    });
    return run(caller, resource, operation);
  }

  return {
    decide,
    decideScope(scope, roles, resource, operation) {
      let caller: TrustedCaller;
      try {
        caller = trustedCallerFromScope(scope, { roleNames: roles });
      } catch {
        return {
          allow: false,
          fields: [],
          rowFilter: null,
          reasons: ['caller cannot be mapped to a policy principal'],
          matchedGrantIds: [],
        };
      }
      return run(caller, resource, operation);
    },
    require(actor, resource, operation) {
      const decision = decide(actor, resource, operation);
      if (!decision.allow) {
        throw new PlatformError('PERMISSION_DENIED', 'You do not have permission to do this');
      }
      return decision;
    },
    permissionsFor(actor) {
      return SHELL_PERMISSION_PROBES.filter(
        (p) => decide(actor, p.resource, p.operation).allow,
      ).map((p) => `${p.resource}:${p.operation}`);
    },
  };
}
