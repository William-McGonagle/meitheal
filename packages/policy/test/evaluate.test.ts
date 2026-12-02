import { beforeEach, describe, expect, it } from 'vitest';
import { EnvironmentId, InstallationId, WorkspaceId, type CallerScope } from '@meitheal/contracts';
import {
  accessRequestSchema,
  authorizeFields,
  createTrustedCaller,
  evaluate,
  isGrantLive,
  isTrustedCaller,
  trustedCallerFromScope,
} from '../src/index.js';
import {
  FUTURE,
  INSTALL,
  NOW,
  PAST,
  SERVICE,
  USER,
  delegatedInstall,
  delegatedService,
  grant,
  installCaller,
  resetGrantSeq,
  serviceCaller,
  userCaller,
} from './helpers.js';

beforeEach(() => {
  resetGrantSeq();
});

describe('default deny', () => {
  it('denies when no grants exist', () => {
    const d = evaluate({
      caller: userCaller(),
      request: { resource: 'db/crm/table/customers', operation: 'read' },
      grants: [],
      now: NOW,
    });
    expect(d.allow).toBe(false);
    expect(d.fields).toEqual([]);
    expect(d.rowFilter).toBeNull();
    expect(d.reasons[0]).toMatch(/default deny/i);
  });

  it('denies when grants exist for a different resource', () => {
    const d = evaluate({
      caller: userCaller(),
      request: { resource: 'db/crm/table/customers', operation: 'read' },
      grants: [
        grant({
          subject: { kind: 'user', id: USER },
          resource: 'db/other/table/x',
          operations: ['read'],
        }),
      ],
      now: NOW,
    });
    expect(d.allow).toBe(false);
  });
});

describe('principal composition', () => {
  it('user acting directly: unions user and role grants', () => {
    const grants = [
      grant({
        id: 'g_user',
        subject: { kind: 'user', id: USER },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        fields: ['name'],
      }),
      grant({
        id: 'g_role',
        subject: { kind: 'role', id: 'member' },
        resource: 'db/crm/table/customers',
        operations: ['update'],
        fields: ['email'],
      }),
    ];

    const asMember = evaluate({
      caller: userCaller(['member']),
      request: { resource: 'db/crm/table/customers', operation: 'read' },
      grants,
      now: NOW,
    });
    expect(asMember.allow).toBe(true);
    expect(asMember.fields).toEqual(['email', 'name']);
    expect(asMember.matchedGrantIds).toEqual(['g_role', 'g_user']);

    const update = evaluate({
      caller: userCaller(['member']),
      request: { resource: 'db/crm/table/customers', operation: 'update' },
      grants,
      now: NOW,
    });
    expect(update.allow).toBe(true);

    const noRole = evaluate({
      caller: userCaller([]),
      request: { resource: 'db/crm/table/customers', operation: 'update' },
      grants,
      now: NOW,
    });
    expect(noRole.allow).toBe(false);
  });

  it('installation alone uses only installation grants', () => {
    const grants = [
      grant({
        subject: { kind: 'user', id: USER },
        resource: 'db/crm/table/customers',
        operations: ['read'],
      }),
      grant({
        id: 'g_ins',
        subject: { kind: 'installation', id: INSTALL },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        fields: ['name'],
      }),
    ];
    const d = evaluate({
      caller: installCaller(),
      request: { resource: 'db/crm/table/customers', operation: 'read' },
      grants,
      now: NOW,
    });
    expect(d.allow).toBe(true);
    expect(d.fields).toEqual(['name']);
    expect(d.matchedGrantIds).toEqual(['g_ins']);
  });

  it('service alone uses only service grants', () => {
    const grants = [
      grant({
        id: 'g_svc',
        subject: { kind: 'service', id: SERVICE },
        resource: 'function/notes.create',
        operations: ['invoke'],
      }),
      grant({
        subject: { kind: 'user', id: USER },
        resource: 'function/notes.create',
        operations: ['invoke'],
      }),
    ];
    const d = evaluate({
      caller: serviceCaller(),
      request: { resource: 'function/notes.create', operation: 'invoke' },
      grants,
      now: NOW,
    });
    expect(d.allow).toBe(true);
    expect(d.matchedGrantIds).toEqual(['g_svc']);
  });

  it('delegated installation = intersection of user(+roles) and installation', () => {
    const grants = [
      grant({
        id: 'g_user',
        subject: { kind: 'user', id: USER },
        resource: 'db/crm/table/customers',
        operations: ['read', 'update'],
        fields: ['name', 'email', 'secret'],
      }),
      grant({
        id: 'g_ins',
        subject: { kind: 'installation', id: INSTALL },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        fields: ['name', 'email'],
      }),
    ];

    const d = evaluate({
      caller: delegatedInstall(),
      request: { resource: 'db/crm/table/customers', operation: 'read' },
      grants,
      now: NOW,
    });
    expect(d.allow).toBe(true);
    expect(d.fields).toEqual(['email', 'name']);
    expect(d.matchedGrantIds).toEqual(['g_ins', 'g_user']);

    const updateDenied = evaluate({
      caller: delegatedInstall(),
      request: { resource: 'db/crm/table/customers', operation: 'update' },
      grants,
      now: NOW,
    });
    expect(updateDenied.allow).toBe(false);
  });

  it('delegated service intersects similarly', () => {
    const grants = [
      grant({
        id: 'g_user',
        subject: { kind: 'user', id: USER },
        resource: 'function/notes.create',
        operations: ['invoke'],
      }),
      grant({
        id: 'g_svc',
        subject: { kind: 'service', id: SERVICE },
        resource: 'function/notes.create',
        operations: ['invoke'],
      }),
    ];
    expect(
      evaluate({
        caller: delegatedService(),
        request: { resource: 'function/notes.create', operation: 'invoke' },
        grants,
        now: NOW,
      }).allow,
    ).toBe(true);

    expect(
      evaluate({
        caller: delegatedService(),
        request: { resource: 'function/notes.create', operation: 'invoke' },
        grants: grants.slice(0, 1),
        now: NOW,
      }).allow,
    ).toBe(false);
  });

  it('empty field intersection denies', () => {
    const grants = [
      grant({
        subject: { kind: 'user', id: USER },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        fields: ['a'],
      }),
      grant({
        subject: { kind: 'installation', id: INSTALL },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        fields: ['b'],
      }),
    ];
    const d = evaluate({
      caller: delegatedInstall(),
      request: { resource: 'db/crm/table/customers', operation: 'read' },
      grants,
      now: NOW,
    });
    expect(d.allow).toBe(false);
    expect(d.reasons.some((r) => /field intersection/i.test(r))).toBe(true);
  });
});

describe('field and predicate union within a subject', () => {
  it('null fields means all; null predicate means all rows (OR absorbs)', () => {
    const grants = [
      grant({
        id: 'g1',
        subject: { kind: 'user', id: USER },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        fields: ['name'],
        rowPredicate: { op: 'eq', field: 'ownerId', value: { ref: 'actor.userId' } },
      }),
      grant({
        id: 'g2',
        subject: { kind: 'user', id: USER },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        fields: null,
        rowPredicate: null,
      }),
    ];
    const d = evaluate({
      caller: userCaller(),
      request: { resource: 'db/crm/table/customers', operation: 'read' },
      grants,
      now: NOW,
    });
    expect(d.allow).toBe(true);
    expect(d.fields).toBe('all');
    expect(d.rowFilter).toBeNull();
  });

  it('AND-combines predicates across delegated principals', () => {
    const userPred = {
      op: 'eq' as const,
      field: 'ownerId',
      value: { ref: 'actor.userId' as const },
    };
    const insPred = { op: 'eq' as const, field: 'status', value: 'active' };
    const grants = [
      grant({
        subject: { kind: 'user', id: USER },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        rowPredicate: userPred,
      }),
      grant({
        subject: { kind: 'installation', id: INSTALL },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        rowPredicate: insPred,
      }),
    ];
    const d = evaluate({
      caller: delegatedInstall(),
      request: { resource: 'db/crm/table/customers', operation: 'read' },
      grants,
      now: NOW,
    });
    expect(d.allow).toBe(true);
    expect(d.rowFilter).toEqual({ op: 'and', args: [userPred, insPred] });
  });
});

describe('revocation and expiry', () => {
  it('isGrantLive respects revokedAt and expiresAt', () => {
    const live = grant({
      subject: { kind: 'user', id: USER },
      resource: 'workspace',
      operations: ['admin'],
      revokedAt: null,
    });
    expect(isGrantLive(live, NOW)).toBe(true);

    const revoked = grant({
      subject: { kind: 'user', id: USER },
      resource: 'workspace',
      operations: ['admin'],
      revokedAt: NOW,
    });
    expect(isGrantLive(revoked, NOW)).toBe(false);

    const expired = grant({
      subject: { kind: 'user', id: USER },
      resource: 'workspace',
      operations: ['admin'],
      expiresAt: PAST,
    });
    expect(isGrantLive(expired, NOW)).toBe(false);

    const notYet = grant({
      subject: { kind: 'user', id: USER },
      resource: 'workspace',
      operations: ['admin'],
      expiresAt: FUTURE,
    });
    expect(isGrantLive(notYet, NOW)).toBe(true);
  });

  it('revoking removes access immediately', () => {
    const grants = [
      grant({
        id: 'g1',
        subject: { kind: 'user', id: USER },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        revokedAt: NOW,
      }),
    ];
    const d = evaluate({
      caller: userCaller(),
      request: { resource: 'db/crm/table/customers', operation: 'read' },
      grants,
      now: NOW,
    });
    expect(d.allow).toBe(false);
  });

  it('expired grants are ignored', () => {
    const grants = [
      grant({
        subject: { kind: 'user', id: USER },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        expiresAt: PAST,
      }),
    ];
    expect(
      evaluate({
        caller: userCaller(),
        request: { resource: 'db/crm/table/customers', operation: 'read' },
        grants,
        now: NOW,
      }).allow,
    ).toBe(false);
  });
});

describe('malformed grants fail closed', () => {
  it('ignores bad grants and reports diagnostics without widening', () => {
    const grants = [
      { id: 'bad', subject: { kind: 'user', id: USER }, resource: '!!!', operations: ['read'] },
      grant({
        id: 'good',
        subject: { kind: 'user', id: USER },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        fields: ['name'],
      }),
    ];
    const d = evaluate({
      caller: userCaller(),
      request: { resource: 'db/crm/table/customers', operation: 'read' },
      grants,
      now: NOW,
    });
    expect(d.allow).toBe(true);
    expect(d.matchedGrantIds).toEqual(['good']);
    expect(d.diagnostics?.some((x) => x.grantId === 'bad')).toBe(true);

    const onlyBad = evaluate({
      caller: userCaller(),
      request: { resource: 'db/crm/table/customers', operation: 'read' },
      grants: [grants[0]!],
      now: NOW,
    });
    expect(onlyBad.allow).toBe(false);
    expect(onlyBad.diagnostics?.length).toBeGreaterThan(0);
  });
});

describe('identity safety', () => {
  it('accessRequestSchema rejects payload identity fields', () => {
    const forged = {
      resource: 'db/crm/table/customers',
      operation: 'read',
      userId: USER,
      installationId: INSTALL,
      actor: { kind: 'user', id: USER },
    };
    const result = accessRequestSchema.safeParse(forged);
    expect(result.success).toBe(false);
  });

  it('evaluate rejects non-branded caller objects', () => {
    const fake = {
      userId: USER,
      roleNames: ['owner'],
    };
    expect(isTrustedCaller(fake)).toBe(false);
    const d = evaluate({
      caller: fake as never,
      request: { resource: 'workspace', operation: 'admin' },
      grants: [
        grant({
          subject: { kind: 'user', id: USER },
          resource: 'workspace',
          operations: ['admin'],
        }),
      ],
      now: NOW,
    });
    expect(d.allow).toBe(false);
    expect(d.reasons.some((r) => /TrustedCaller/i.test(r))).toBe(true);
  });

  it('trustedCallerFromScope maps CallerScope without trusting request payloads', () => {
    const scope: CallerScope = {
      workspaceId: WorkspaceId.parse('ws_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'),
      environmentId: EnvironmentId.parse('env_ffffffffffffffffffffffffffffffff'),
      actor: { kind: 'user', id: USER },
      installationId: INSTALL,
      depth: 0,
    };
    const caller = trustedCallerFromScope(scope, { roleNames: ['member'] });
    expect(isTrustedCaller(caller)).toBe(true);
    expect(caller.userId).toBe(USER);
    expect(caller.installationId).toBe(INSTALL);
    expect(caller.roleNames).toEqual(['member']);

    // InstallationId on a forged plain object still needs createTrustedCaller
    expect(
      isTrustedCaller({
        userId: USER,
        roleNames: [],
        installationId: InstallationId.parse(INSTALL),
      }),
    ).toBe(false);
  });

  it('createTrustedCaller is the only path to a branded caller', () => {
    const c = createTrustedCaller({ userId: USER, roleNames: ['viewer'] });
    expect(isTrustedCaller(c)).toBe(true);
  });
});

describe('authorizeFields', () => {
  it('reject vs project modes', () => {
    const decision = evaluate({
      caller: userCaller(),
      request: { resource: 'db/crm/table/customers', operation: 'read' },
      grants: [
        grant({
          subject: { kind: 'user', id: USER },
          resource: 'db/crm/table/customers',
          operations: ['read'],
          fields: ['name', 'email'],
        }),
      ],
      now: NOW,
    });

    expect(authorizeFields(decision, ['name', 'secret'], 'reject')).toMatchObject({
      ok: false,
      denied: ['secret'],
    });
    expect(authorizeFields(decision, ['name', 'secret'], 'project')).toEqual({
      ok: true,
      fields: ['name'],
      mode: 'project',
    });
    expect(authorizeFields(decision, ['secret'], 'project').ok).toBe(false);
  });
});

describe('determinism', () => {
  it('same input yields same output with stable ordering', () => {
    const grants = [
      grant({
        id: 'g_b',
        subject: { kind: 'user', id: USER },
        resource: 'db/crm/*',
        operations: ['read'],
        fields: ['b', 'a'],
      }),
      grant({
        id: 'g_a',
        subject: { kind: 'role', id: 'member' },
        resource: 'db/crm/table/customers',
        operations: ['read'],
        fields: ['c', 'a'],
      }),
      { not: 'a grant' },
    ];
    const input = {
      caller: userCaller(['member']),
      request: { resource: 'db/crm/table/customers', operation: 'read' as const },
      grants,
      now: NOW,
    };
    const a = evaluate(input);
    const b = evaluate(input);
    expect(a).toEqual(b);
    expect(a.matchedGrantIds).toEqual(['g_a', 'g_b']);
    expect(a.fields).toEqual(['a', 'b', 'c']);
    if (a.diagnostics && b.diagnostics) {
      expect(a.diagnostics).toEqual(b.diagnostics);
    }
  });
});
