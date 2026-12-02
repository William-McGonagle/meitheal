/**
 * Deep-freeze plain JSON-like values. Published SchemaIR objects are immutable.
 * In strict mode, mutation attempts throw; otherwise they are ignored.
 */

export function freezeDeep<T>(value: T): Readonly<T> {
  return freezeWalk(value, new Set<object>()) as Readonly<T>;
}

function freezeWalk(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value !== 'object') return value;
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
  if (!Object.isFrozen(value)) return false;
  if (Array.isArray(value)) {
    return value.every((item) => isDeepFrozen(item));
  }
  return Object.keys(value).every((key) => isDeepFrozen((value as Record<string, unknown>)[key]));
}
