import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import {
  grantFieldsSchema,
  nullableRowPredicateSchema,
  operationsSchema,
  resourcePatternSchema,
  SUBJECT_KINDS,
  type Operation,
  type SubjectKind,
} from '@meitheal/policy';
import { transaction } from './driver.js';
import type { Clock } from './identity.js';

/**
 * Persistence for access grants (control database). Evaluation lives in `@meitheal/policy`; this module only
 * stores and loads grants. Default deny: nothing here grants access except explicit, non-revoked rows.
 * Revocation is a timestamp (history is kept). Built-in role grants are seeded idempotently under fixed IDs and
 * are never recreated once revoked, so an owner can tighten them.
 */

const systemClock: Clock = { now: () => new Date() };

interface GrantSeed {
  id: string;
  role: string;
  resource: string;
  operations: readonly Operation[];
}

/**
 * Built-in role grants. Deliberately small: application functions are NOT granted by role — access to an app's
 * functions is an explicit grant made when it is installed/linked.
 */
export const BUILTIN_GRANTS: readonly GrantSeed[] = [
  {
    id: 'grant_builtin_owner_workspace',
    role: 'owner',
    resource: 'workspace/*',
    operations: ['read', 'admin'],
  },
  {
    id: 'grant_builtin_owner_db',
    role: 'owner',
    resource: 'db/*',
    operations: ['read', 'create', 'update', 'delete', 'admin'],
  },
  {
    id: 'grant_builtin_owner_function',
    role: 'owner',
    resource: 'function/*',
    operations: ['invoke'],
  },
  {
    id: 'grant_builtin_owner_interface',
    role: 'owner',
    resource: 'interface/*',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_developer_workspace',
    role: 'developer',
    resource: 'workspace',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_developer_logs',
    role: 'developer',
    resource: 'workspace/logs',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_developer_databases',
    role: 'developer',
    resource: 'workspace/databases',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_developer_schemas',
    role: 'developer',
    resource: 'workspace/schemas',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_developer_apps',
    role: 'developer',
    resource: 'workspace/apps',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_developer_releases',
    role: 'developer',
    resource: 'workspace/releases',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_developer_functions',
    role: 'developer',
    resource: 'workspace/functions',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_developer_interfaces',
    role: 'developer',
    resource: 'workspace/interfaces',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_developer_events',
    role: 'developer',
    resource: 'workspace/events',
    operations: ['read', 'admin'],
  },
  {
    id: 'grant_builtin_owner_events',
    role: 'owner',
    resource: 'workspace/events',
    operations: ['read', 'admin'],
  },
  {
    id: 'grant_builtin_developer_workflows',
    role: 'developer',
    resource: 'workspace/workflows',
    operations: ['read', 'admin'],
  },
  {
    id: 'grant_builtin_developer_interface',
    role: 'developer',
    resource: 'interface/*',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_member_workspace',
    role: 'member',
    resource: 'workspace',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_member_interface',
    role: 'member',
    resource: 'interface/*',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_viewer_workspace',
    role: 'viewer',
    resource: 'workspace',
    operations: ['read'],
  },
  {
    id: 'grant_builtin_viewer_interface',
    role: 'viewer',
    resource: 'interface/*',
    operations: ['read'],
  },
];

export interface StoredGrant {
  id: string;
  subject: { kind: SubjectKind; id: string };
  resource: string;
  operations: Operation[];
  fields: string[] | null;
  rowPredicate: unknown;
  createdAt: string;
  createdBy: string;
  revokedAt: string | null;
}

/** Insert missing built-in grants (INSERT OR IGNORE: revoked built-ins stay revoked). */
export function seedBuiltinGrants(db: DatabaseSync, clock: Clock = systemClock): void {
  const createdAt = clock.now().toISOString();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO grants
       (id, subject_kind, subject_id, resource, operations, fields, row_predicate, created_at, created_by, revoked_at)
     VALUES (?, 'role', ?, ?, ?, NULL, NULL, ?, 'system', NULL)`,
  );
  transaction(db, () => {
    for (const g of BUILTIN_GRANTS) {
      insert.run(g.id, g.role, g.resource, JSON.stringify([...g.operations]), createdAt);
    }
  });
}

interface GrantRow {
  id: string;
  subject_kind: SubjectKind;
  subject_id: string;
  resource: string;
  operations: string;
  fields: string | null;
  row_predicate: string | null;
  created_at: string;
  created_by: string;
  revoked_at: string | null;
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Malformed JSON is surfaced as an invalid value; the policy evaluator fails closed on it.
    return { __malformed: true };
  }
}

function toStored(row: GrantRow): StoredGrant {
  return {
    id: row.id,
    subject: { kind: row.subject_kind, id: row.subject_id },
    resource: row.resource,
    operations: parseJson(row.operations) as Operation[],
    fields: parseJson(row.fields) as string[] | null,
    rowPredicate: parseJson(row.row_predicate),
    createdAt: row.created_at,
    createdBy: row.created_by,
    revokedAt: row.revoked_at,
  };
}

/** All grants (live and revoked). Pass to the policy evaluator, which ignores malformed/revoked ones. */
export function listGrants(
  db: DatabaseSync,
  options: { includeRevoked?: boolean } = {},
): StoredGrant[] {
  const rows = db
    .prepare(
      `SELECT * FROM grants ${options.includeRevoked ? '' : 'WHERE revoked_at IS NULL'} ORDER BY rowid`,
    )
    .all() as unknown as GrantRow[];
  return rows.map(toStored);
}

export interface NewGrant {
  subjectKind: SubjectKind;
  subjectId: string;
  resource: string;
  operations: readonly string[];
  fields?: readonly string[] | null | undefined;
  rowPredicate?: unknown;
  createdBy: string;
  clock?: Clock;
}

/** Validate and store a grant. Unknown subjects, malformed resources and empty operation sets are rejected. */
export function createGrant(db: DatabaseSync, input: NewGrant): StoredGrant {
  if (!SUBJECT_KINDS.includes(input.subjectKind)) {
    throw new PlatformError('VALIDATION_FAILED', 'Unknown subject kind');
  }
  const resource = resourcePatternSchema.safeParse(input.resource);
  if (!resource.success) {
    throw new PlatformError('VALIDATION_FAILED', `Invalid resource pattern "${input.resource}"`);
  }
  const operations = operationsSchema.safeParse([...input.operations]);
  if (!operations.success || operations.data.length === 0) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      'operations must be a non-empty list of valid operations',
    );
  }
  const fields = grantFieldsSchema.safeParse(input.fields === undefined ? null : input.fields);
  if (!fields.success) throw new PlatformError('VALIDATION_FAILED', 'Invalid field list');
  const predicate = nullableRowPredicateSchema.safeParse(input.rowPredicate ?? null);
  if (!predicate.success) throw new PlatformError('VALIDATION_FAILED', 'Invalid row predicate');

  if (input.subjectKind === 'user') {
    const exists = db.prepare('SELECT 1 AS x FROM users WHERE id = ?').get(input.subjectId);
    if (!exists) throw new PlatformError('NOT_FOUND', 'Unknown user');
  } else if (input.subjectKind === 'role') {
    const exists = db.prepare('SELECT 1 AS x FROM roles WHERE name = ?').get(input.subjectId);
    if (!exists) throw new PlatformError('NOT_FOUND', 'Unknown role');
  }

  const id = `grant_${randomBytes(12).toString('hex')}`;
  const createdAt = (input.clock ?? systemClock).now().toISOString();
  db.prepare(
    `INSERT INTO grants
       (id, subject_kind, subject_id, resource, operations, fields, row_predicate, created_at, created_by, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    id,
    input.subjectKind,
    input.subjectId,
    resource.data,
    JSON.stringify(operations.data),
    fields.data === null ? null : JSON.stringify(fields.data),
    predicate.data === null ? null : JSON.stringify(predicate.data),
    createdAt,
    input.createdBy,
  );
  return {
    id,
    subject: { kind: input.subjectKind, id: input.subjectId },
    resource: resource.data,
    operations: operations.data,
    fields: fields.data,
    rowPredicate: predicate.data,
    createdAt,
    createdBy: input.createdBy,
    revokedAt: null,
  };
}

/** Revoke a grant (idempotent for already-revoked grants; unknown IDs are NOT_FOUND). */
export function revokeGrant(db: DatabaseSync, id: string, clock: Clock = systemClock): void {
  const row = db.prepare('SELECT revoked_at FROM grants WHERE id = ?').get(id) as
    { revoked_at: string | null } | undefined;
  if (!row) throw new PlatformError('NOT_FOUND', 'Unknown grant');
  if (row.revoked_at !== null) return;
  db.prepare('UPDATE grants SET revoked_at = ? WHERE id = ?').run(clock.now().toISOString(), id);
}
