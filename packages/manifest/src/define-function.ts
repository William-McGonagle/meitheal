import { FunctionId, isValidVersion, type JsonValue } from '@meitheal/contracts';
import type { ZodType } from 'zod';
import {
  assertKnownCapabilityId,
  type CapabilityRequirement,
  type KnownCapabilityId,
} from './capabilities.js';
import { isAuthMode, type AuthMode } from './auth-mode.js';
import { ManifestAuthoringError } from './errors.js';
import { parseManifestGrants, type ManifestGrantRequest } from './grants.js';
import { freezeDeep } from './freeze.js';
import {
  MAX_CAPABILITY_REQUIREMENTS,
  MAX_ERROR_CODE_LENGTH,
  MAX_FUNCTION_ERRORS,
  RESERVED_PREFIX,
} from './limits.js';
export interface FunctionAccess {
  readonly grants: readonly ManifestGrantRequest[];
}

export interface FunctionDefinitionInput<I = unknown, O = unknown> {
  readonly id: string;
  readonly version: string;
  readonly input: ZodType<I>;
  readonly output: ZodType<O>;
  readonly errors?: readonly string[];
  readonly access: FunctionAccess;
  readonly requires?: readonly CapabilityRequirement[];
  /** Caller authentication mode. Default `session`; file-level `"use no-auth"` etc. override. */
  readonly auth?: AuthMode;
  readonly handler: (ctx: unknown, input: I) => Promise<O> | O;
}

/**
 * Authoring-time function definition.
 * The handler is kept on the definition for runtime wiring but is **never**
 * serialized into the manifest (only JSON Schema + digests of input/output).
 *
 * Generics are erased on the stored shape so heterogeneous function lists typecheck;
 * {@link defineFunction} still accepts typed Zod schemas at the call site.
 */
export interface FunctionDefinition {
  readonly id: string;
  readonly version: string;
  readonly input: ZodType;
  readonly output: ZodType;
  readonly errors: readonly string[];
  readonly access: FunctionAccess;
  readonly requires: readonly CapabilityRequirement[];
  /** Present only when authored with `auth`; absent means `session`. */
  readonly auth?: AuthMode;
  readonly handler: (ctx: unknown, input: unknown) => Promise<unknown> | unknown;
  readonly __brand: 'FunctionDefinition';
}

function parseRequires(
  input: readonly CapabilityRequirement[] | undefined,
  path: string,
): readonly CapabilityRequirement[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    throw new ManifestAuthoringError('requires must be an array', path);
  }
  if (input.length > MAX_CAPABILITY_REQUIREMENTS) {
    throw new ManifestAuthoringError(
      `requires exceed limit of ${MAX_CAPABILITY_REQUIREMENTS}`,
      path,
    );
  }
  const out: CapabilityRequirement[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (item === null || typeof item !== 'object') {
      throw new ManifestAuthoringError('capability requirement must be an object', `${path}[${i}]`);
    }
    let id: KnownCapabilityId;
    try {
      id = assertKnownCapabilityId(item.id, `${path}[${i}].id`);
    } catch (err) {
      throw new ManifestAuthoringError(
        err instanceof Error ? err.message : String(err),
        `${path}[${i}].id`,
      );
    }
    if (seen.has(id)) {
      throw new ManifestAuthoringError(`duplicate capability "${id}"`, `${path}[${i}].id`);
    }
    seen.add(id);
    const optional = item.optional === true;
    if (item.minProtocol !== undefined) {
      if (typeof item.minProtocol !== 'string' || !isValidVersion(item.minProtocol)) {
        throw new ManifestAuthoringError(
          `minProtocol must be a strict semver`,
          `${path}[${i}].minProtocol`,
        );
      }
      out.push(
        optional
          ? { id, minProtocol: item.minProtocol, optional }
          : { id, minProtocol: item.minProtocol },
      );
    } else {
      out.push(optional ? { id, optional } : { id });
    }
  }
  return out;
}

/**
 * Declare a portable backend function contract + handler.
 * Tree-shakeable and side-effect free at import time.
 */
export function defineFunction<I, O>(input: FunctionDefinitionInput<I, O>): FunctionDefinition {
  if (input === null || typeof input !== 'object') {
    throw new ManifestAuthoringError('defineFunction input must be an object', 'function');
  }

  const idResult = FunctionId.safeParse(input.id);
  if (!idResult.success) {
    throw new ManifestAuthoringError(
      `function id must be a lowercase dotted slug (got "${String(input.id)}")`,
      'function.id',
    );
  }
  if (idResult.data.toLowerCase().startsWith(RESERVED_PREFIX)) {
    throw new ManifestAuthoringError(
      `function id uses reserved prefix "${RESERVED_PREFIX}"`,
      'function.id',
    );
  }

  if (typeof input.version !== 'string' || !isValidVersion(input.version)) {
    throw new ManifestAuthoringError(
      `function version must be a valid semver (got "${String(input.version)}")`,
      'function.version',
    );
  }

  if (input.input === undefined || input.output === undefined) {
    throw new ManifestAuthoringError('input and output Zod schemas are required', 'function');
  }
  if (typeof input.handler !== 'function') {
    throw new ManifestAuthoringError('handler must be a function', 'function.handler');
  }

  if (input.access === null || typeof input.access !== 'object' || Array.isArray(input.access)) {
    throw new ManifestAuthoringError('access must be an object', 'function.access');
  }
  const grants = parseManifestGrants(input.access.grants ?? [], 'function.access.grants');

  let errors: readonly string[] = [];
  if (input.errors !== undefined) {
    if (!Array.isArray(input.errors)) {
      throw new ManifestAuthoringError('errors must be an array', 'function.errors');
    }
    if (input.errors.length > MAX_FUNCTION_ERRORS) {
      throw new ManifestAuthoringError(
        `errors exceed limit of ${MAX_FUNCTION_ERRORS}`,
        'function.errors',
      );
    }
    const seen = new Set<string>();
    for (let i = 0; i < input.errors.length; i++) {
      const code = input.errors[i];
      if (typeof code !== 'string' || code.length === 0 || code.length > MAX_ERROR_CODE_LENGTH) {
        throw new ManifestAuthoringError('invalid error code', `function.errors[${i}]`);
      }
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(code)) {
        throw new ManifestAuthoringError('error code must be UPPER_SNAKE', `function.errors[${i}]`);
      }
      if (seen.has(code)) {
        throw new ManifestAuthoringError(`duplicate error code "${code}"`, `function.errors[${i}]`);
      }
      seen.add(code);
    }
    errors = [...input.errors];
  }

  const requires = parseRequires(input.requires, 'function.requires');

  if (input.auth !== undefined && !isAuthMode(input.auth)) {
    throw new ManifestAuthoringError(
      `auth must be "session", "none" or "api-key" (got "${String(input.auth)}")`,
      'function.auth',
    );
  }

  return freezeDeep({
    id: idResult.data,
    version: input.version,
    input: input.input,
    output: input.output,
    errors,
    access: { grants },
    requires,
    ...(input.auth !== undefined ? { auth: input.auth } : {}),
    handler: input.handler as FunctionDefinition['handler'],
    __brand: 'FunctionDefinition',
  }) as FunctionDefinition;
}

/** Serializable function contract fragment (no handler). */
export interface FunctionContractJson {
  readonly id: string;
  readonly version: string;
  readonly inputSchema: { readonly [key: string]: JsonValue };
  readonly inputDigest: string;
  readonly outputSchema: { readonly [key: string]: JsonValue };
  readonly outputDigest: string;
  readonly errors: readonly string[];
  readonly grants: readonly ManifestGrantRequest[];
  readonly requires: readonly CapabilityRequirement[];
}
