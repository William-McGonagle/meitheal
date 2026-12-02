/**
 * Split `<Slot>` props into JSON-serializable data and function callbacks.
 * React elements / functions cannot cross the iframe boundary as values.
 */

const RESERVED = new Set(['id', 'children', 'className', 'style']);

export interface SplitSlotPropsResult {
  readonly data: Record<string, unknown>;
  readonly callbacks: Record<string, (...args: unknown[]) => unknown>;
  readonly callbackIds: string[];
}

export function splitSlotProps(props: Record<string, unknown>): SplitSlotPropsResult {
  const data: Record<string, unknown> = {};
  const callbacks: Record<string, (...args: unknown[]) => unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (RESERVED.has(key)) continue;
    if (typeof value === 'function') {
      callbacks[key] = value as (...args: unknown[]) => unknown;
      continue;
    }
    // Drop non-JSON values (symbols, undefined, React elements).
    if (value === undefined) continue;
    if (typeof value === 'symbol') continue;
    if (typeof value === 'bigint') continue;
    if (isReactElement(value)) continue;
    data[key] = value;
  }
  // Ensure JSON-cloneable (throws on cycles / weird types).
  const cloned = JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
  return {
    data: cloned,
    callbacks,
    callbackIds: Object.keys(callbacks),
  };
}

function isReactElement(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && '$$typeof' in (value as Record<string, unknown>)
  );
}
