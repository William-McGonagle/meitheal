/** Re-export / thin wrapper around the runner's JSON Schema subset validator for event payloads. */

import { PlatformError, type JsonValue } from '@meitheal/contracts';
import { validateAgainstJsonSchema } from '../exec/exec-validate.js';

export function assertEventPayload(
  schema: { readonly [key: string]: JsonValue },
  payload: unknown,
  correlationId?: string,
): asserts payload is JsonValue {
  const result = validateAgainstJsonSchema(schema, payload);
  if (!result.ok) {
    throw new PlatformError('VALIDATION_FAILED', 'Event payload does not match contract', {
      ...(correlationId !== undefined ? { correlationId } : {}),
      details: { errors: result.errors.slice(0, 20) },
    });
  }
}
