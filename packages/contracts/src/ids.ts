import { z } from 'zod';

/**
 * Branded, prefix-validated stable IDs. Generated IDs are opaque; callers must not parse them.
 * Slug identifiers (app/schema/function IDs) are human-authored and dotted.
 */

const SUFFIX = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';

function prefixed<B extends string>(prefix: string, _brand: B) {
  return z
    .string()
    .regex(new RegExp(`^${prefix}_${SUFFIX}$`), `must match ${prefix}_<id>`)
    .brand<B>();
}

export const WorkspaceId = prefixed('ws', 'WorkspaceId');
export type WorkspaceId = z.infer<typeof WorkspaceId>;

/** Opaque protocol scope. The local runner supplies a fixed value internally. */
export const EnvironmentId = prefixed('env', 'EnvironmentId');
export type EnvironmentId = z.infer<typeof EnvironmentId>;

export const UserId = prefixed('usr', 'UserId');
export type UserId = z.infer<typeof UserId>;

export const ServicePrincipalId = prefixed('svc', 'ServicePrincipalId');
export type ServicePrincipalId = z.infer<typeof ServicePrincipalId>;

export const InstallationId = prefixed('ins', 'InstallationId');
export type InstallationId = z.infer<typeof InstallationId>;

export const ReleaseId = prefixed('rel', 'ReleaseId');
export type ReleaseId = z.infer<typeof ReleaseId>;

export const EventId = prefixed('evt', 'EventId');
export type EventId = z.infer<typeof EventId>;

export const CorrelationId = prefixed('cor', 'CorrelationId');
export type CorrelationId = z.infer<typeof CorrelationId>;

export const IdempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{1,128}$/, 'invalid idempotency key')
  .brand<'IdempotencyKey'>();
export type IdempotencyKey = z.infer<typeof IdempotencyKey>;

const SLUG = /^[a-z][a-z0-9-]{0,63}(\.[a-z][a-z0-9-]{0,63}){0,7}$/;

function slug<B extends string>(_brand: B) {
  return z.string().max(256).regex(SLUG, 'must be a lowercase dotted slug').brand<B>();
}

export const AppId = slug('AppId');
export type AppId = z.infer<typeof AppId>;

export const SchemaId = slug('SchemaId');
export type SchemaId = z.infer<typeof SchemaId>;

export const FunctionId = slug('FunctionId');
export type FunctionId = z.infer<typeof FunctionId>;

export const InterfaceId = slug('InterfaceId');
export type InterfaceId = z.infer<typeof InterfaceId>;

export const EventContractId = slug('EventContractId');
export type EventContractId = z.infer<typeof EventContractId>;

export const CapabilityId = slug('CapabilityId');
export type CapabilityId = z.infer<typeof CapabilityId>;

/** Logical database alias. Never interpreted as a filesystem path. */
export const DatabaseAlias = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,47}$/, 'invalid database alias')
  .brand<'DatabaseAlias'>();
export type DatabaseAlias = z.infer<typeof DatabaseAlias>;

export type IdPrefix = 'ws' | 'env' | 'usr' | 'svc' | 'ins' | 'rel' | 'evt' | 'cor';

/** Generate a new opaque ID using the platform-neutral Web Crypto API. */
export function newId(prefix: 'ws'): WorkspaceId;
export function newId(prefix: 'env'): EnvironmentId;
export function newId(prefix: 'usr'): UserId;
export function newId(prefix: 'svc'): ServicePrincipalId;
export function newId(prefix: 'ins'): InstallationId;
export function newId(prefix: 'rel'): ReleaseId;
export function newId(prefix: 'evt'): EventId;
export function newId(prefix: 'cor'): CorrelationId;
export function newId(prefix: IdPrefix): string {
  return `${prefix}_${globalThis.crypto.randomUUID().replaceAll('-', '')}`;
}
