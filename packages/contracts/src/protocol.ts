import { z } from 'zod';
import { capabilityDiscoverySchema } from './capabilities.js';
import { PlatformError } from './errors.js';
import {
  CorrelationId,
  EnvironmentId,
  FunctionId,
  IdempotencyKey,
  InstallationId,
  ReleaseId,
  ServicePrincipalId,
  UserId,
  WorkspaceId,
} from './ids.js';
import { jsonValueSchema } from './canonical-json.js';
import {
  compareVersions,
  parseRange,
  satisfies,
  semverSchema,
  versionRangeSchema,
} from './semver.js';

/** Wire protocol versions implemented by this contracts package. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['1.0.0'] as const;
/** Range of protocol versions this package's client side can speak. Keep in sync with the list above. */
export const CLIENT_PROTOCOL_RANGE = '^1.0.0';
export const MAX_INVOCATION_DEADLINE_MS = 15 * 60 * 1000;
export const MAX_INVOCATION_DEPTH = 8;

// ---- handshake ---------------------------------------------------------------

export const runtimeKindSchema = z.enum(['local-runner', 'hosted']);

export const handshakeRequestSchema = z
  .object({
    sdk: z.object({ name: z.string().min(1).max(128), version: semverSchema }).strict(),
    /** Range of protocol versions the client can speak. */
    protocol: versionRangeSchema,
    /** Capabilities the client requires, as "<id>@<range>". Server reports which are unmet. */
    requiredCapabilities: z
      .array(z.object({ id: z.string().max(128), range: versionRangeSchema }).strict())
      .max(64)
      .default([]),
  })
  .strict();
export type HandshakeRequest = z.input<typeof handshakeRequestSchema>;

export const handshakeResponseSchema = z
  .object({
    protocolVersion: semverSchema,
    runtime: z.object({ kind: runtimeKindSchema, version: semverSchema }).strict(),
    /** SDK versions this runtime accepts. */
    sdkRange: versionRangeSchema,
    capabilities: capabilityDiscoverySchema,
    correlationId: CorrelationId,
  })
  .strict();
export type HandshakeResponse = z.infer<typeof handshakeResponseSchema>;

export interface ServerInfo {
  runtime: { kind: z.infer<typeof runtimeKindSchema>; version: string };
  protocolVersions: readonly string[];
  sdkRange: string;
}

/**
 * Pure negotiation: choose the highest mutually supported protocol and verify the SDK range.
 * Throws UNSUPPORTED_PROTOCOL with machine-readable details (never internal paths).
 */
export function negotiateProtocol(
  request: z.output<typeof handshakeRequestSchema>,
  server: ServerInfo,
): { protocolVersion: string } {
  const range = parseRange(request.protocol);
  const mutual = server.protocolVersions
    .filter((v) => satisfies(v, range))
    .sort((a, b) => compareVersions(b, a))[0];
  if (mutual === undefined) {
    throw new PlatformError('UNSUPPORTED_PROTOCOL', 'No mutually supported protocol version', {
      details: {
        reason: 'protocol',
        clientRange: request.protocol,
        serverSupported: [...server.protocolVersions],
      },
    });
  }
  if (!satisfies(request.sdk.version, server.sdkRange)) {
    throw new PlatformError('UNSUPPORTED_PROTOCOL', 'SDK version is not accepted by this runtime', {
      details: {
        reason: 'sdk',
        sdkVersion: request.sdk.version,
        acceptedSdkRange: server.sdkRange,
      },
    });
  }
  return { protocolVersion: mutual };
}

// ---- invocation --------------------------------------------------------------

/** Request an app/SDK sends over a transport. It carries NO authoritative identity. */
export const invocationRequestSchema = z
  .object({
    protocolVersion: semverSchema,
    correlationId: CorrelationId,
    idempotencyKey: IdempotencyKey.optional(),
    target: z
      .object({
        kind: z.literal('function'),
        id: FunctionId,
        /** Exact version or range; the trusted side resolves it against the pinned release. */
        version: versionRangeSchema.optional(),
      })
      .strict(),
    input: jsonValueSchema,
    deadlineMs: z.number().int().min(1).max(MAX_INVOCATION_DEADLINE_MS).optional(),
  })
  .strict();
export type InvocationRequest = z.input<typeof invocationRequestSchema>;

export const actorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), id: UserId }).strict(),
  z.object({ kind: z.literal('service'), id: ServicePrincipalId }).strict(),
  z.object({ kind: z.literal('system') }).strict(),
]);
export type Actor = z.infer<typeof actorSchema>;

/**
 * Caller scope is derived by the TRUSTED boundary from session/invocation credentials, never taken
 * from request payloads. It is attached to a request to form an InvocationEnvelope for the dispatcher.
 */
export const callerScopeSchema = z
  .object({
    workspaceId: WorkspaceId,
    /** Opaque protocol scope; the local runner uses a fixed internal value. */
    environmentId: EnvironmentId,
    actor: actorSchema,
    installationId: InstallationId.optional(),
    releaseId: ReleaseId.optional(),
    /** Nested app-to-app call depth, bounded by MAX_INVOCATION_DEPTH. */
    depth: z.number().int().min(0).max(MAX_INVOCATION_DEPTH).default(0),
  })
  .strict();
export type CallerScope = z.infer<typeof callerScopeSchema>;

export interface InvocationEnvelope {
  request: z.output<typeof invocationRequestSchema>;
  scope: CallerScope;
}

export const invocationResponseSchema = z
  .object({
    correlationId: CorrelationId,
    output: jsonValueSchema,
  })
  .strict();
export type InvocationResponse = z.infer<typeof invocationResponseSchema>;
