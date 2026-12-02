import { PlatformError } from '@meitheal/contracts';

/** Thrown when authoring props fail runtime validation. */
export function authoringError(message: string, details?: Record<string, unknown>): PlatformError {
  return new PlatformError('VALIDATION_FAILED', message, {
    details: details ?? {},
  });
}

/** Thrown when a requested UI capability is not supported by the protocol baseline. */
export function unavailable(feature: string, message: string): PlatformError {
  return new PlatformError('CAPABILITY_UNAVAILABLE', message, {
    details: { feature },
  });
}
