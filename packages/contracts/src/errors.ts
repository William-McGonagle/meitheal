import { z } from 'zod';

/**
 * Structured error codes shared by every transport and runtime.
 * Unsupported features MUST use CAPABILITY_UNAVAILABLE (never a fabricated success).
 */
export const ERROR_CODES = [
  'INVALID_REQUEST',
  'VALIDATION_FAILED',
  'UNAUTHENTICATED',
  'PERMISSION_DENIED',
  'NOT_FOUND',
  'CONFLICT',
  'UNSUPPORTED_PROTOCOL',
  'CAPABILITY_UNAVAILABLE',
  'DEADLINE_EXCEEDED',
  'CANCELLED',
  'RESOURCE_EXHAUSTED',
  'INTERNAL',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const errorCodeSchema = z.enum(ERROR_CODES);

const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'DEADLINE_EXCEEDED',
  'RESOURCE_EXHAUSTED',
]);

/** Whether an error code is retryable by default. Ambiguous side effects are never auto-retried. */
export function isRetryableByDefault(code: ErrorCode): boolean {
  return RETRYABLE.has(code);
}

/** JSON-compatible detail bag. Must never contain secrets, tokens or filesystem paths. */
export const errorDetailsSchema = z.record(z.string(), z.unknown());

export const wireErrorSchema = z.object({
  code: errorCodeSchema,
  message: z.string().max(2000),
  retryable: z.boolean(),
  correlationId: z.string().max(128).optional(),
  details: errorDetailsSchema.optional(),
});

export type WireError = z.infer<typeof wireErrorSchema>;

export interface PlatformErrorOptions {
  retryable?: boolean;
  correlationId?: string | undefined;
  details?: Record<string, unknown> | undefined;
  cause?: unknown;
}

export class PlatformError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly correlationId: string | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, options: PlatformErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'PlatformError';
    this.code = code;
    this.retryable = options.retryable ?? isRetryableByDefault(code);
    this.correlationId = options.correlationId;
    this.details = options.details;
  }

  toWire(): WireError {
    const wire: WireError = { code: this.code, message: this.message, retryable: this.retryable };
    if (this.correlationId !== undefined) wire.correlationId = this.correlationId;
    if (this.details !== undefined) wire.details = this.details;
    return wire;
  }

  static fromWire(wire: WireError): PlatformError {
    return new PlatformError(wire.code, wire.message, {
      retryable: wire.retryable,
      correlationId: wire.correlationId,
      details: wire.details,
    });
  }
}

export function isPlatformError(value: unknown): value is PlatformError {
  return value instanceof PlatformError;
}

/** Convert any thrown value into a wire error without leaking internals. */
export function toWireError(error: unknown, correlationId?: string): WireError {
  if (isPlatformError(error)) {
    const wire = error.toWire();
    if (wire.correlationId === undefined && correlationId !== undefined) {
      wire.correlationId = correlationId;
    }
    return wire;
  }
  const wire: WireError = { code: 'INTERNAL', message: 'Internal error', retryable: false };
  if (correlationId !== undefined) wire.correlationId = correlationId;
  return wire;
}

export function capabilityUnavailable(
  capability: string,
  reason?: string,
  correlationId?: string,
): PlatformError {
  return new PlatformError(
    'CAPABILITY_UNAVAILABLE',
    reason === undefined
      ? `Capability "${capability}" is unavailable`
      : `Capability "${capability}" is unavailable: ${reason}`,
    { correlationId, details: { capability } },
  );
}

/** Result envelope used by every transport method. Protocol-level failures are values, not throws. */
export type WireResult<T> = { ok: true; value: T } | { ok: false; error: WireError };

export function wireResultSchema<T extends z.ZodType>(value: T) {
  return z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), value }),
    z.object({ ok: z.literal(false), error: wireErrorSchema }),
  ]);
}

export function ok<T>(value: T): WireResult<T> {
  return { ok: true, value };
}

export function fail<T = never>(error: unknown, correlationId?: string): WireResult<T> {
  return { ok: false, error: toWireError(error, correlationId) };
}

/** Unwrap a WireResult, throwing the structured PlatformError on failure. */
export function unwrap<T>(result: WireResult<T>): T {
  if (result.ok) return result.value;
  throw PlatformError.fromWire(result.error);
}
