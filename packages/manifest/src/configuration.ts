import { ManifestAuthoringError } from './errors.js';
import {
  CONFIG_KEY_PATTERN,
  FORBIDDEN_KEYS,
  MAX_CONFIG_KEY_LENGTH,
  MAX_CONFIG_KEYS,
  MAX_STRING_LENGTH,
} from './limits.js';

export const CONFIG_VALUE_TYPES = ['string', 'number', 'boolean', 'string[]'] as const;
export type ConfigValueType = (typeof CONFIG_VALUE_TYPES)[number];

export interface ConfigurationKey {
  readonly key: string;
  readonly type: ConfigValueType;
  readonly required: boolean;
  /** Secrets never have defaults. */
  readonly secret: boolean;
  readonly default?: string | number | boolean | readonly string[];
  readonly description?: string;
}

export function parseConfigurationKeys(input: unknown, path: string): readonly ConfigurationKey[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    throw new ManifestAuthoringError('configuration must be an array', path);
  }
  if (input.length > MAX_CONFIG_KEYS) {
    throw new ManifestAuthoringError(`configuration exceeds limit of ${MAX_CONFIG_KEYS}`, path);
  }
  const seen = new Set<string>();
  const out: ConfigurationKey[] = [];
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new ManifestAuthoringError('configuration entry must be an object', `${path}[${i}]`);
    }
    const rec = item as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      if (FORBIDDEN_KEYS.has(k)) {
        throw new ManifestAuthoringError(`forbidden key "${k}"`, `${path}[${i}]`);
      }
    }
    if (typeof rec['key'] !== 'string' || !CONFIG_KEY_PATTERN.test(rec['key'])) {
      throw new ManifestAuthoringError(
        `invalid config key "${String(rec['key'])}"`,
        `${path}[${i}].key`,
      );
    }
    if (rec['key'].length > MAX_CONFIG_KEY_LENGTH) {
      throw new ManifestAuthoringError('config key too long', `${path}[${i}].key`);
    }
    if (seen.has(rec['key'])) {
      throw new ManifestAuthoringError(`duplicate config key "${rec['key']}"`, `${path}[${i}].key`);
    }
    seen.add(rec['key']);

    if (
      typeof rec['type'] !== 'string' ||
      !(CONFIG_VALUE_TYPES as readonly string[]).includes(rec['type'])
    ) {
      throw new ManifestAuthoringError('invalid config type', `${path}[${i}].type`);
    }
    const type = rec['type'] as ConfigValueType;
    const required = rec['required'] === true;
    const secret = rec['secret'] === true;

    if ('default' in rec && rec['default'] !== undefined) {
      if (secret) {
        throw new ManifestAuthoringError(
          'secret configuration keys must not declare a default',
          `${path}[${i}].default`,
        );
      }
      validateDefault(type, rec['default'], `${path}[${i}].default`);
    }

    const entry: ConfigurationKey = {
      key: rec['key'],
      type,
      required,
      secret,
    };
    if ('default' in rec && rec['default'] !== undefined) {
      (entry as { default?: ConfigurationKey['default'] }).default = rec[
        'default'
      ] as ConfigurationKey['default'];
    }
    if (typeof rec['description'] === 'string') {
      if (rec['description'].length > MAX_STRING_LENGTH) {
        throw new ManifestAuthoringError('description too long', `${path}[${i}].description`);
      }
      (entry as { description?: string }).description = rec['description'];
    }
    out.push(entry);
  }
  return out;
}

function validateDefault(type: ConfigValueType, value: unknown, path: string): void {
  switch (type) {
    case 'string':
      if (typeof value !== 'string' || value.length > MAX_STRING_LENGTH) {
        throw new ManifestAuthoringError('default must be a string', path);
      }
      return;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
        throw new ManifestAuthoringError('default must be a safe integer number', path);
      }
      return;
    case 'boolean':
      if (typeof value !== 'boolean') {
        throw new ManifestAuthoringError('default must be a boolean', path);
      }
      return;
    case 'string[]':
      if (!Array.isArray(value) || value.length > 64) {
        throw new ManifestAuthoringError('default must be a string array', path);
      }
      for (const s of value) {
        if (typeof s !== 'string' || s.length > MAX_STRING_LENGTH) {
          throw new ManifestAuthoringError('default string[] entries must be strings', path);
        }
      }
      return;
  }
}
