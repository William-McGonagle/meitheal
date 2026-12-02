/**
 * Deep-freeze plain JSON-like values. Published manifests and definition shells are immutable.
 * Zod schemas and functions are left unfrozen so JSON-Schema conversion and handlers keep working.
 */

function isZodLike(value: object): boolean {
  // Zod 4 schemas expose `_zod` / `~standard` and parse/safeParse.
  if ('_zod' in value || '~standard' in value) return true;
  const rec = value as { parse?: unknown; safeParse?: unknown };
  return typeof rec.parse === 'function' && typeof rec.safeParse === 'function';
}

export function freezeDeep<T>(value: T): Readonly<T> {
  return freezeWalk(value, new Set<object>()) as Readonly<T>;
}

function freezeWalk(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (typeof value === 'function') return value;
  if (isZodLike(value)) return value;
  if (seen.has(value)) return value;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      freezeWalk(value[i], seen);
    }
    return Object.freeze(value);
  }

  for (const key of Object.keys(value)) {
    freezeWalk((value as Record<string, unknown>)[key], seen);
  }
  return Object.freeze(value);
}

export function isDeepFrozen(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true;
  if (typeof value === 'function') return true;
  if (isZodLike(value)) return true;
  if (!Object.isFrozen(value)) return false;
  if (Array.isArray(value)) {
    return value.every((item) => isDeepFrozen(item));
  }
  return Object.keys(value).every((key) => isDeepFrozen((value as Record<string, unknown>)[key]));
}
