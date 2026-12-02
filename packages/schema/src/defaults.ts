import type { FieldIR, SchemaIR, TableIR } from './ir-types.js';

/**
 * Trusted-side provider for generated defaults.
 * The schema package never generates uuid/now itself.
 */
export interface DefaultValueProvider {
  readonly uuid: () => string;
  readonly now: () => string;
  /** Optional calendar date (YYYY-MM-DD); defaults to UTC date of `now()`. */
  readonly today?: () => string;
}

export interface MaterializeOptions {
  readonly provider: DefaultValueProvider;
  /** When true, fill generated/literal defaults for missing keys. */
  readonly applyDefaults?: boolean;
}

function applyFieldDefault(
  field: FieldIR,
  provider: DefaultValueProvider,
): string | number | boolean | undefined {
  if (field.default === undefined) return undefined;
  if (field.default.kind === 'generated') {
    if (field.default.value === 'uuid') return provider.uuid();
    if (field.type.kind === 'date') {
      if (provider.today) return provider.today();
      return provider.now().slice(0, 10);
    }
    return provider.now();
  }
  return field.default.value;
}

/**
 * Materialize create-input defaults using a trusted provider for `uuid`/`now`.
 * Does not invent values — generated defaults require the provider.
 * Returns a new object; does not mutate `input`.
 */
export function materializeDefaults(
  table: TableIR,
  input: Readonly<Record<string, unknown>>,
  options: MaterializeOptions,
): Record<string, unknown> {
  const apply = options.applyDefaults !== false;
  const out: Record<string, unknown> = { ...input };

  if (!apply) return out;

  for (const field of table.fields) {
    if (Object.prototype.hasOwnProperty.call(out, field.name)) continue;
    if (field.default === undefined) continue;
    const value = applyFieldDefault(field, options.provider);
    if (value !== undefined) out[field.name] = value;
  }

  return out;
}

/** Look up a table IR by mutable name. */
export function findTableByName(ir: SchemaIR, name: string): TableIR | undefined {
  return ir.tables.find((t) => t.name === name);
}

/** Look up a table IR by stable id. */
export function findTableById(ir: SchemaIR, id: string): TableIR | undefined {
  return ir.tables.find((t) => t.id === id);
}
