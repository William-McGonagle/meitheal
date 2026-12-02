import { EventContractId, isValidVersion, type JsonValue } from '@meitheal/contracts';
import type { ZodType } from 'zod';
import { ManifestAuthoringError } from './errors.js';
import { freezeDeep } from './freeze.js';
import { RESERVED_PREFIX } from './limits.js';

export interface EventDefinitionInput<P = unknown> {
  readonly id: string;
  readonly version: string;
  readonly payload: ZodType<P>;
}

/**
 * Versioned event contract declaration.
 * Payload is a Zod schema; the manifest records JSON Schema + digest only.
 */
export interface EventDefinition {
  readonly id: string;
  readonly version: string;
  readonly payload: ZodType;
  readonly __brand: 'EventDefinition';
}

export function defineEvent<P>(input: EventDefinitionInput<P>): EventDefinition {
  if (input === null || typeof input !== 'object') {
    throw new ManifestAuthoringError('defineEvent input must be an object', 'event');
  }

  const idResult = EventContractId.safeParse(input.id);
  if (!idResult.success) {
    throw new ManifestAuthoringError(
      `event id must be a lowercase dotted slug (got "${String(input.id)}")`,
      'event.id',
    );
  }
  if (idResult.data.toLowerCase().startsWith(RESERVED_PREFIX)) {
    throw new ManifestAuthoringError(
      `event id uses reserved prefix "${RESERVED_PREFIX}"`,
      'event.id',
    );
  }

  if (typeof input.version !== 'string' || !isValidVersion(input.version)) {
    throw new ManifestAuthoringError(
      `event version must be a valid semver (got "${String(input.version)}")`,
      'event.version',
    );
  }

  if (input.payload === undefined) {
    throw new ManifestAuthoringError('payload Zod schema is required', 'event.payload');
  }

  return freezeDeep({
    id: idResult.data,
    version: input.version,
    payload: input.payload,
    __brand: 'EventDefinition',
  }) as EventDefinition;
}

export interface EventContractJson {
  readonly id: string;
  readonly version: string;
  readonly payloadSchema: { readonly [key: string]: JsonValue };
  readonly payloadDigest: string;
}
