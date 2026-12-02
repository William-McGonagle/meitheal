import { isJsonValue, type JsonValue } from '@meitheal/contracts';
import { ManifestAuthoringError } from './errors.js';
import { FORBIDDEN_KEYS, MAX_INTERFACE_ADAPTERS, SURFACE_SLOT_PATTERN } from './limits.js';
import { isValidBoundedRange, minVersionOfRange, satisfies } from './semver-range.js';

/**
 * Declarative, bounded adapter that lets an older extension keep working against a newer interface
 * contract. There is no code here: only renames, drops, constants and slot-id aliases, so the trusted
 * runner can apply it without evaluating anything supplied by an application.
 *
 *   rename:   { newField: 'oldField' }   (new contract field is shown to old consumers under its old name)
 *   drop:     ['newOnlyField']           (hidden from old consumers)
 *   defaults: { oldField: value }        (supplied when the new contract no longer carries the field)
 *   slots:    { oldSlotId: 'newSlotId' }
 *   actions:  { oldActionId: 'newActionId' }
 */
export interface InterfaceAdapterInput {
  /** Bounded range of OLD interface versions this adapter keeps working. */
  readonly from: string;
  readonly context?: {
    readonly rename?: { readonly [newName: string]: string };
    readonly drop?: readonly string[];
    readonly defaults?: { readonly [oldName: string]: JsonValue };
  };
  readonly slots?: { readonly [oldSlotId: string]: string };
  readonly actions?: { readonly [oldActionId: string]: string };
}

export interface ManifestInterfaceAdapter {
  readonly from: string;
  readonly context?: {
    readonly rename?: { readonly [newName: string]: string };
    readonly drop?: readonly string[];
    readonly defaults?: { readonly [oldName: string]: JsonValue };
  };
  readonly slots?: { readonly [oldSlotId: string]: string };
  readonly actions?: { readonly [oldActionId: string]: string };
}

const FIELD = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const ACTION_ID = /^[a-z][a-z0-9_-]{0,63}(\.[a-z][a-z0-9_-]{0,63}){0,7}$/;
const MAX_ENTRIES = 32;

function sortedRecord<T>(rec: { readonly [k: string]: T }): { [k: string]: T } {
  const out: { [k: string]: T } = {};
  for (const key of Object.keys(rec).sort()) out[key] = rec[key] as T;
  return out;
}

function parseStringMap(
  input: unknown,
  path: string,
  keyOk: (k: string) => boolean,
  valueOk: (v: string) => boolean,
): { [k: string]: string } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ManifestAuthoringError('must be an object', path);
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_ENTRIES) {
    throw new ManifestAuthoringError(`at most ${MAX_ENTRIES} entries`, path);
  }
  const out: { [k: string]: string } = {};
  for (const [k, v] of entries) {
    if (FORBIDDEN_KEYS.has(k) || !keyOk(k)) {
      throw new ManifestAuthoringError(`invalid key "${k}"`, path);
    }
    if (typeof v !== 'string' || !valueOk(v)) {
      throw new ManifestAuthoringError(`invalid value for "${k}"`, `${path}.${k}`);
    }
    out[k] = v;
  }
  return sortedRecord(out);
}

export function parseInterfaceAdapters(
  input: readonly InterfaceAdapterInput[] | undefined,
  path: string,
): readonly ManifestInterfaceAdapter[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > MAX_INTERFACE_ADAPTERS) {
    throw new ManifestAuthoringError(
      `adapters must be an array of at most ${MAX_INTERFACE_ADAPTERS}`,
      path,
    );
  }
  const out: ManifestInterfaceAdapter[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < input.length; i++) {
    const p = `${path}[${i}]`;
    const a = input[i];
    if (a === null || typeof a !== 'object' || Array.isArray(a)) {
      throw new ManifestAuthoringError('adapter must be an object', p);
    }
    if (typeof a.from !== 'string' || !isValidBoundedRange(a.from)) {
      throw new ManifestAuthoringError('adapter from must be a bounded semver range', `${p}.from`);
    }
    if (seen.has(a.from)) {
      throw new ManifestAuthoringError(`duplicate adapter range "${a.from}"`, `${p}.from`);
    }
    seen.add(a.from);

    const entry: {
      from: string;
      context?: NonNullable<ManifestInterfaceAdapter['context']>;
      slots?: { [k: string]: string };
      actions?: { [k: string]: string };
    } = { from: a.from };

    if (a.context !== undefined) {
      const c = a.context;
      if (c === null || typeof c !== 'object' || Array.isArray(c)) {
        throw new ManifestAuthoringError('adapter context must be an object', `${p}.context`);
      }
      const ctx: {
        rename?: { [k: string]: string };
        drop?: string[];
        defaults?: { [k: string]: JsonValue };
      } = {};
      if (c.rename !== undefined) {
        ctx.rename = parseStringMap(
          c.rename,
          `${p}.context.rename`,
          (k) => FIELD.test(k),
          (v) => FIELD.test(v),
        );
      }
      if (c.drop !== undefined) {
        if (!Array.isArray(c.drop) || c.drop.length > MAX_ENTRIES) {
          throw new ManifestAuthoringError('drop must be a short array', `${p}.context.drop`);
        }
        const drop: string[] = [];
        for (const name of c.drop) {
          if (typeof name !== 'string' || !FIELD.test(name) || FORBIDDEN_KEYS.has(name)) {
            throw new ManifestAuthoringError('invalid dropped field', `${p}.context.drop`);
          }
          if (!drop.includes(name)) drop.push(name);
        }
        ctx.drop = drop.sort();
      }
      if (c.defaults !== undefined) {
        if (c.defaults === null || typeof c.defaults !== 'object' || Array.isArray(c.defaults)) {
          throw new ManifestAuthoringError('defaults must be an object', `${p}.context.defaults`);
        }
        const defaults: { [k: string]: JsonValue } = {};
        const entries = Object.entries(c.defaults);
        if (entries.length > MAX_ENTRIES) {
          throw new ManifestAuthoringError('too many defaults', `${p}.context.defaults`);
        }
        for (const [k, v] of entries) {
          if (!FIELD.test(k) || FORBIDDEN_KEYS.has(k) || !isJsonValue(v)) {
            throw new ManifestAuthoringError(`invalid default "${k}"`, `${p}.context.defaults`);
          }
          defaults[k] = v;
        }
        ctx.defaults = sortedRecord(defaults);
      }
      entry.context = ctx;
    }
    if (a.slots !== undefined) {
      entry.slots = parseStringMap(
        a.slots,
        `${p}.slots`,
        (k) => SURFACE_SLOT_PATTERN.test(k),
        (v) => SURFACE_SLOT_PATTERN.test(v),
      );
    }
    if (a.actions !== undefined) {
      entry.actions = parseStringMap(
        a.actions,
        `${p}.actions`,
        (k) => ACTION_ID.test(k),
        (v) => ACTION_ID.test(v),
      );
    }
    out.push(entry);
  }
  return out.sort((x, y) => (x.from < y.from ? -1 : x.from > y.from ? 1 : 0));
}

/**
 * Adapter that keeps an extension written for `extensionRange` working on an interface that no longer
 * satisfies it. Chosen by the LOWEST version the extension accepts, so the adapter must cover the line
 * the extension was written against.
 */
export function findInterfaceAdapter(
  adapters: readonly ManifestInterfaceAdapter[],
  extensionRange: string,
): ManifestInterfaceAdapter | undefined {
  let floor: string;
  try {
    floor = minVersionOfRange(extensionRange);
  } catch {
    return undefined;
  }
  return adapters.find((a) => {
    try {
      return satisfies(floor, a.from);
    } catch {
      return false;
    }
  });
}

/** Present a (current-contract) context to an extension written for an older contract. */
export function adaptContext(
  adapter: ManifestInterfaceAdapter,
  context: { readonly [key: string]: JsonValue },
): { [key: string]: JsonValue } {
  const out: { [key: string]: JsonValue } = { ...context };
  const rename = adapter.context?.rename ?? {};
  for (const [newName, oldName] of Object.entries(rename)) {
    if (Object.prototype.hasOwnProperty.call(out, newName)) {
      out[oldName] = out[newName] as JsonValue;
      delete out[newName];
    }
  }
  for (const name of adapter.context?.drop ?? []) delete out[name];
  const defaults = adapter.context?.defaults ?? {};
  for (const [name, value] of Object.entries(defaults)) {
    if (!Object.prototype.hasOwnProperty.call(out, name)) out[name] = value;
  }
  return out;
}

/** Map an extension's (old) slot id onto the current contract's slot id. */
export function adaptSlotId(adapter: ManifestInterfaceAdapter | undefined, slotId: string): string {
  return adapter?.slots?.[slotId] ?? slotId;
}

export function adaptActionId(
  adapter: ManifestInterfaceAdapter | undefined,
  actionId: string,
): string {
  return adapter?.actions?.[actionId] ?? actionId;
}
