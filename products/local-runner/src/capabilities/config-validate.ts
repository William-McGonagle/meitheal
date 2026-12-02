/**
 * Installation config validation (Phase 13.03): Zod schema from manifest configuration,
 * versioned values, mock secret references, no plaintext secret logging.
 */

import { z } from 'zod';
import { PlatformError } from '@meitheal/contracts';
import type { ConfigurationKey } from '@meitheal/manifest';

const MOCK_SECRET_RE = /^mock:\/\/local\/[a-z0-9][a-z0-9._/-]{0,200}$/i;

export type ConfigFormField = {
  readonly key: string;
  readonly type: ConfigurationKey['type'];
  readonly required: boolean;
  readonly secret: boolean;
  readonly description?: string;
  readonly default?: ConfigurationKey['default'];
};

/** UI form descriptor derived from the app manifest configuration list. */
export function configFormFields(keys: readonly ConfigurationKey[]): readonly ConfigFormField[] {
  return keys.map((k) => {
    const field: ConfigFormField = {
      key: k.key,
      type: k.type,
      required: k.required,
      secret: k.secret,
    };
    if (k.description !== undefined) {
      (field as { description?: string }).description = k.description;
    }
    if (k.default !== undefined) {
      (field as { default?: ConfigurationKey['default'] }).default = k.default;
    }
    return field;
  });
}

function valueSchemaFor(key: ConfigurationKey): z.ZodType<unknown> {
  switch (key.type) {
    case 'string':
      return z.string().max(8_000);
    case 'number':
      return z.number().finite().safe();
    case 'boolean':
      return z.boolean();
    case 'string[]':
      return z.array(z.string().max(8_000)).max(64);
  }
}

/**
 * Build a Zod object schema from manifest configuration keys.
 * Secret values may be plaintext (local only) or `mock://local/...` references — never cloud imports.
 */
export function buildConfigZodSchema(
  keys: readonly ConfigurationKey[],
): z.ZodObject<Record<string, z.ZodTypeAny>> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const key of keys) {
    let schema = valueSchemaFor(key);
    if (key.secret) {
      schema = z.union([
        z.string().max(8_000),
        z.string().regex(MOCK_SECRET_RE, 'secret must be local value or mock://local/...'),
      ]);
    }
    if (!key.required && key.default === undefined) {
      shape[key.key] = schema.optional();
    } else if (!key.required) {
      shape[key.key] = schema.optional();
    } else {
      shape[key.key] = schema;
    }
  }
  return z.object(shape).strict();
}

export function validateInstallationConfig(
  keys: readonly ConfigurationKey[],
  raw: Record<string, unknown>,
): Record<string, string> {
  // Apply defaults for non-secret optional keys before required checks.
  const withDefaults: Record<string, unknown> = { ...raw };
  for (const k of keys) {
    if (withDefaults[k.key] === undefined && k.default !== undefined && !k.secret) {
      withDefaults[k.key] = k.default;
    }
  }
  for (const k of keys) {
    if (k.required && (withDefaults[k.key] === undefined || withDefaults[k.key] === '')) {
      throw new PlatformError('VALIDATION_FAILED', `Missing required config key "${k.key}"`);
    }
    if (k.secret && typeof withDefaults[k.key] === 'string') {
      const v = withDefaults[k.key] as string;
      if (v.startsWith('mock://') && !MOCK_SECRET_RE.test(v)) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          `Invalid mock secret reference for "${k.key}" (cloud imports are not allowed)`,
        );
      }
    }
  }

  // Coerce stringy CLI/UI inputs for number/boolean when provided as strings.
  const coerced: Record<string, unknown> = {};
  for (const k of keys) {
    const v = withDefaults[k.key];
    if (v === undefined) continue;
    if (k.type === 'number' && typeof v === 'string' && /^-?\d+$/.test(v)) {
      coerced[k.key] = Number(v);
    } else if (k.type === 'boolean' && (v === 'true' || v === 'false')) {
      coerced[k.key] = v === 'true';
    } else if (k.type === 'string[]' && typeof v === 'string') {
      try {
        const parsed: unknown = JSON.parse(v);
        coerced[k.key] = parsed;
      } catch {
        coerced[k.key] = v.split(',').map((s) => s.trim());
      }
    } else {
      coerced[k.key] = v;
    }
  }

  const schema = buildConfigZodSchema(keys);
  const parsed = schema.safeParse(coerced);
  if (!parsed.success) {
    throw new PlatformError('VALIDATION_FAILED', 'Configuration validation failed', {
      details: {
        issues: parsed.error.issues.slice(0, 20).map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      },
    });
  }

  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value === undefined) continue;
    out[key] = typeof value === 'string' ? value : JSON.stringify(value);
  }
  return out;
}

/** Redact secret values for logs / plans. */
export function redactConfigForLog(
  keys: readonly ConfigurationKey[],
  values: Record<string, string>,
): Record<string, string | { secret: true; set: boolean; mock?: boolean }> {
  const byKey = new Map(keys.map((k) => [k.key, k]));
  const out: Record<string, string | { secret: true; set: boolean; mock?: boolean }> = {};
  for (const [k, v] of Object.entries(values)) {
    const meta = byKey.get(k);
    if (meta?.secret) {
      out[k] = {
        secret: true,
        set: v.length > 0,
        ...(v.startsWith('mock://local/') ? { mock: true } : {}),
      };
    } else {
      out[k] = v;
    }
  }
  return out;
}
