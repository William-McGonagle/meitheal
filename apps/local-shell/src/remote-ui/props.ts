/**
 * Allowlisted prop extraction for the trusted host renderer.
 * Unknown component types / banned props never reach Astryx or the DOM.
 */

import {
  BANNED_PROP_KEYS,
  COMPONENT_PROPS_SCHEMAS,
  COMPONENT_REGISTRY,
  COMPONENT_TYPES,
  isKnownComponentType,
  type ComponentType,
} from '@meitheal/ui-protocol';

export const ALLOWLISTED_TYPES: ReadonlySet<string> = new Set(COMPONENT_TYPES);

export type PropFilterResult =
  | { readonly ok: true; readonly type: ComponentType; readonly props: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly code: 'UNKNOWN_TYPE' | 'BANNED_PROP' | 'UNKNOWN_PROP' | 'INVALID_PROPS';
    };

const ACTION_KEYS = new Set(['onClick', 'onSubmit', 'onChange', 'onClose']);

export function isBannedPropKey(key: string): boolean {
  if (BANNED_PROP_KEYS.has(key)) return true;
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true;
  if (/^on[A-Z]/.test(key) && !ACTION_KEYS.has(key)) return true;
  return false;
}

/**
 * Filter a node's type+props through the closed registry.
 * Returns safe, schema-validated props only — never raw style/class/html.
 */
export function filterNodeProps(type: unknown, props: unknown): PropFilterResult {
  if (typeof type !== 'string' || !isKnownComponentType(type)) {
    return {
      ok: false,
      reason: `Unknown component type "${String(type)}"`,
      code: 'UNKNOWN_TYPE',
    };
  }
  if (props === null || typeof props !== 'object' || Array.isArray(props)) {
    return { ok: false, reason: 'props must be a plain object', code: 'INVALID_PROPS' };
  }

  const record = props as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (isBannedPropKey(key)) {
      return { ok: false, reason: `Banned prop "${key}"`, code: 'BANNED_PROP' };
    }
  }

  const allowed = new Set(COMPONENT_REGISTRY[type].props.map((p) => p.name));
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return { ok: false, reason: `Unknown prop "${key}" on ${type}`, code: 'UNKNOWN_PROP' };
    }
  }

  const schema = COMPONENT_PROPS_SCHEMAS[type];
  const parsed = schema.safeParse(record);
  if (!parsed.success) {
    return {
      ok: false,
      reason: parsed.error.issues[0]?.message ?? `Invalid props for ${type}`,
      code: 'INVALID_PROPS',
    };
  }

  // Re-build a plain object from parsed data (drops prototypes / extras).
  const safe: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed.data as Record<string, unknown>)) {
    if (v !== undefined) safe[k] = v;
  }
  return { ok: true, type, props: safe };
}

/** True if a value looks like an attempt to smuggle HTML/CSS into text. */
export function looksLikeHtmlOrScript(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('<script') ||
    lower.includes('</script') ||
    lower.includes('javascript:') ||
    lower.includes('onerror=') ||
    lower.includes('onload=')
  );
}
