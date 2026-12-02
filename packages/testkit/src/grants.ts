import {
  createGrant,
  revokeGrant,
  type NewGrant,
  type StoredGrant,
} from '@meitheal/adapter-sqlite';
import type { DatabaseSync } from 'node:sqlite';

/** Create a grant against the real control DB (integration tests). */
export function grantFixture(db: DatabaseSync, input: NewGrant): StoredGrant {
  return createGrant(db, input);
}

export function revokeGrantFixture(db: DatabaseSync, grantId: string): void {
  revokeGrant(db, grantId);
}

export function grantUserResource(
  db: DatabaseSync,
  input: {
    userId: string;
    resource: string;
    operations: readonly string[];
    fields?: readonly string[] | undefined;
    createdBy?: string;
  },
): StoredGrant {
  return createGrant(db, {
    subjectKind: 'user',
    subjectId: input.userId,
    resource: input.resource,
    operations: [...input.operations],
    ...(input.fields !== undefined ? { fields: [...input.fields] } : {}),
    createdBy: input.createdBy ?? 'usr_testkit',
  });
}
