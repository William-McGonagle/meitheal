import { InstallationId, ServicePrincipalId, UserId, encodeTimestamp } from '@meitheal/contracts';
import {
  createTrustedCaller,
  type Grant,
  type Operation,
  type RowPredicate,
  type TrustedCaller,
} from '../src/index.js';

export const NOW = '2024-06-15T12:00:00.000Z';
export const PAST = '2024-01-01T00:00:00.000Z';
export const FUTURE = '2025-01-01T00:00:00.000Z';

export const USER = UserId.parse('usr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
export const USER_B = UserId.parse('usr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
export const INSTALL = InstallationId.parse('ins_cccccccccccccccccccccccccccccccc');
export const SERVICE = ServicePrincipalId.parse('svc_dddddddddddddddddddddddddddddddd');

export function ts(date: Date = new Date('2024-06-15T12:00:00.000Z')): string {
  return encodeTimestamp(date);
}

let grantSeq = 0;

export function resetGrantSeq(): void {
  grantSeq = 0;
}

export function grant(partial: {
  id?: string;
  subject: Grant['subject'];
  resource: string;
  operations: Operation[];
  fields?: string[] | null;
  rowPredicate?: RowPredicate | null;
  createdAt?: string;
  createdBy?: string;
  revokedAt?: string | null;
  expiresAt?: string;
}): Grant {
  grantSeq += 1;
  const base = {
    id: partial.id ?? `grant_${grantSeq}`,
    subject: partial.subject,
    resource: partial.resource,
    operations: partial.operations,
    fields: partial.fields === undefined ? null : partial.fields,
    rowPredicate: partial.rowPredicate === undefined ? null : partial.rowPredicate,
    createdAt: (partial.createdAt ?? PAST) as Grant['createdAt'],
    createdBy: partial.createdBy ?? 'usr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    revokedAt: (partial.revokedAt === undefined ? null : partial.revokedAt) as Grant['revokedAt'],
  };
  if (partial.expiresAt !== undefined) {
    return { ...base, expiresAt: partial.expiresAt as Grant['expiresAt'] };
  }
  return base;
}

export function userCaller(roleNames: string[] = []): TrustedCaller {
  return createTrustedCaller({ userId: USER, roleNames });
}

export function installCaller(): TrustedCaller {
  return createTrustedCaller({ installationId: INSTALL });
}

export function serviceCaller(): TrustedCaller {
  return createTrustedCaller({ serviceId: SERVICE });
}

export function delegatedInstall(roleNames: string[] = []): TrustedCaller {
  return createTrustedCaller({
    userId: USER,
    roleNames,
    installationId: INSTALL,
  });
}

export function delegatedService(roleNames: string[] = []): TrustedCaller {
  return createTrustedCaller({
    userId: USER,
    roleNames,
    serviceId: SERVICE,
  });
}
