import type { JsonValue } from '@meitheal/contracts';
import {
  MAX_DECIMAL_PRECISION,
  MAX_ENUM_VALUE_LENGTH,
  MAX_ENUM_VALUES,
  MIN_DECIMAL_PRECISION,
  MIN_DECIMAL_SCALE,
} from './limits.js';
import { assertIdentifier, SchemaAuthoringError } from './identifiers.js';
import type {
  CheckConstraintIR,
  DefaultValueIR,
  FieldIR,
  FieldTypeIR,
  OnDeleteAction,
  ReferenceIR,
} from './ir-types.js';

export interface FieldOptions {
  readonly id: string;
}

export interface DecimalOptions extends FieldOptions {
  readonly precision: number;
  readonly scale: number;
}

export interface EnumOptions extends FieldOptions {
  readonly values: readonly string[];
}

export type LiteralDefault = string | number | boolean;
export type GeneratedDefault = 'uuid' | 'now';
export type FieldDefault = LiteralDefault | GeneratedDefault;

export type SameDbReferenceInput = {
  readonly kind: 'same-db';
  readonly tableId: string;
  readonly onDelete?: OnDeleteAction;
};

export type CrossDbReferenceInput = {
  readonly kind: 'cross-db';
  readonly schemaId: string;
  readonly tableId: string;
  readonly onDelete?: OnDeleteAction;
};

export type PlatformUserReferenceInput = {
  readonly kind: 'platform-user';
  readonly onDelete?: OnDeleteAction;
};

export type ReferenceInput =
  SameDbReferenceInput | CrossDbReferenceInput | PlatformUserReferenceInput;

/** Mutable field builder used during authoring; frozen into FieldIR on canonicalize. */
export class FieldBuilder {
  readonly #id: string;
  readonly #type: FieldTypeIR;
  #nullable = false;
  #unique = false;
  #default: DefaultValueIR | undefined;
  #references: ReferenceIR | undefined;
  #sealed = false;

  constructor(id: string, type: FieldTypeIR) {
    assertIdentifier('fieldId', id, `fields.${id}`);
    this.#id = id;
    this.#type = type;
  }

  /** Stable field id (author-declared). */
  get id(): string {
    return this.#id;
  }

  nullable(): this {
    this.#assertOpen();
    this.#nullable = true;
    return this;
  }

  unique(): this {
    this.#assertOpen();
    this.#unique = true;
    return this;
  }

  default(value: FieldDefault): this {
    this.#assertOpen();
    if (value === 'uuid' || value === 'now') {
      this.#default = { kind: 'generated', value };
    } else {
      this.#default = { kind: 'literal', value };
    }
    return this;
  }

  references(input: ReferenceInput): this {
    this.#assertOpen();
    const onDelete: OnDeleteAction = input.onDelete ?? 'restrict';
    const cascadeRisky = onDelete === 'cascade';

    if (input.kind === 'same-db') {
      assertIdentifier('tableId', input.tableId, `fields.${this.#id}.references.tableId`);
      this.#references = {
        kind: 'same-db',
        tableId: input.tableId,
        onDelete,
        cascadeRisky,
      };
    } else if (input.kind === 'cross-db') {
      if (typeof input.schemaId !== 'string' || input.schemaId.length === 0) {
        throw new SchemaAuthoringError('cross-db schemaId is required', `fields.${this.#id}`);
      }
      assertIdentifier('tableId', input.tableId, `fields.${this.#id}.references.tableId`);
      this.#references = {
        kind: 'cross-db',
        schemaId: input.schemaId,
        tableId: input.tableId,
        onDelete,
        cascadeRisky,
      };
    } else {
      this.#references = { kind: 'platform-user', onDelete, cascadeRisky };
    }
    return this;
  }

  /** @internal Build a mutable FieldIR snapshot (name filled by table). */
  _build(name: string): FieldIR {
    this.#sealed = true;
    assertIdentifier('name', name, `fields.${this.#id}.name`);
    const field: FieldIR = {
      id: this.#id,
      name,
      type: cloneType(this.#type),
      nullable: this.#nullable,
      unique: this.#unique,
      ...(this.#default !== undefined ? { default: cloneDefault(this.#default) } : {}),
      ...(this.#references !== undefined ? { references: { ...this.#references } } : {}),
    };
    return field;
  }

  #assertOpen(): void {
    if (this.#sealed) {
      throw new SchemaAuthoringError('Field builder is sealed', `fields.${this.#id}`);
    }
  }
}

function cloneType(type: FieldTypeIR): FieldTypeIR {
  if (type.kind === 'decimal') {
    return { kind: 'decimal', precision: type.precision, scale: type.scale };
  }
  if (type.kind === 'enum') {
    return { kind: 'enum', values: [...type.values] };
  }
  return { kind: type.kind };
}

function cloneDefault(d: DefaultValueIR): DefaultValueIR {
  if (d.kind === 'generated') return { kind: 'generated', value: d.value };
  return { kind: 'literal', value: d.value };
}

function requireId(opts: FieldOptions, path: string): string {
  if (opts === null || typeof opts !== 'object' || typeof opts.id !== 'string') {
    throw new SchemaAuthoringError('Field options must include id', path);
  }
  return opts.id;
}

function buildEnumType(values: readonly string[], path: string): FieldTypeIR {
  if (!Array.isArray(values) || values.length === 0) {
    throw new SchemaAuthoringError('enum must have at least one value', path);
  }
  if (values.length > MAX_ENUM_VALUES) {
    throw new SchemaAuthoringError(`enum exceeds ${MAX_ENUM_VALUES} values`, path);
  }
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v !== 'string' || v.length === 0 || v.length > MAX_ENUM_VALUE_LENGTH) {
      throw new SchemaAuthoringError('enum values must be non-empty strings ≤ 64 chars', path);
    }
    if (seen.has(v)) {
      throw new SchemaAuthoringError(`duplicate enum value "${v}"`, path);
    }
    seen.add(v);
  }
  return { kind: 'enum', values: [...values] };
}

/**
 * Field type builders. Every field requires a stable `id` separate from its mutable name.
 *
 * @example
 * ```ts
 * table('customers', {
 *   id: 'tbl_customer',
 *   primaryKey: ['fld_id'],
 *   fields: {
 *     id: t.uuid({ id: 'fld_id' }).unique(),
 *     name: t.text({ id: 'fld_name' }),
 *     balance: t.decimal({ id: 'fld_balance', precision: 19, scale: 4 }).default('0'),
 *     status: t.enum({ id: 'fld_status', values: ['active', 'inactive'] }),
 *     ownerId: t.uuid({ id: 'fld_owner' }).references({ kind: 'platform-user' }),
 *   },
 * })
 * ```
 */
export const t = {
  uuid(opts: FieldOptions): FieldBuilder {
    return new FieldBuilder(requireId(opts, 'uuid'), { kind: 'uuid' });
  },

  text(opts: FieldOptions): FieldBuilder {
    return new FieldBuilder(requireId(opts, 'text'), { kind: 'text' });
  },

  integer(opts: FieldOptions): FieldBuilder {
    return new FieldBuilder(requireId(opts, 'integer'), { kind: 'integer' });
  },

  bigint(opts: FieldOptions): FieldBuilder {
    return new FieldBuilder(requireId(opts, 'bigint'), { kind: 'bigint' });
  },

  /**
   * Exact decimal — never float. Stored/validated as canonical decimal strings.
   * `precision` is total significant digits; `scale` is digits after the decimal point.
   */
  decimal(opts: DecimalOptions): FieldBuilder {
    const id = requireId(opts, 'decimal');
    const { precision, scale } = opts;
    if (
      !Number.isInteger(precision) ||
      precision < MIN_DECIMAL_PRECISION ||
      precision > MAX_DECIMAL_PRECISION
    ) {
      throw new SchemaAuthoringError(
        `decimal precision must be an integer ${MIN_DECIMAL_PRECISION}..${MAX_DECIMAL_PRECISION}`,
        `fields.${id}`,
      );
    }
    if (!Number.isInteger(scale) || scale < MIN_DECIMAL_SCALE || scale > precision) {
      throw new SchemaAuthoringError(
        `decimal scale must be an integer 0..precision (${precision})`,
        `fields.${id}`,
      );
    }
    return new FieldBuilder(id, { kind: 'decimal', precision, scale });
  },

  boolean(opts: FieldOptions): FieldBuilder {
    return new FieldBuilder(requireId(opts, 'boolean'), { kind: 'boolean' });
  },

  enum(opts: EnumOptions): FieldBuilder {
    const id = requireId(opts, 'enum');
    return new FieldBuilder(id, buildEnumType(opts.values, `fields.${id}`));
  },

  json(opts: FieldOptions): FieldBuilder {
    return new FieldBuilder(requireId(opts, 'json'), { kind: 'json' });
  },

  timestamp(opts: FieldOptions): FieldBuilder {
    return new FieldBuilder(requireId(opts, 'timestamp'), { kind: 'timestamp' });
  },

  date(opts: FieldOptions): FieldBuilder {
    return new FieldBuilder(requireId(opts, 'date'), { kind: 'date' });
  },
} as const;

export interface IndexDef {
  readonly id: string;
  /** Field stable IDs; order is preserved for composite indexes. */
  readonly fields: readonly string[];
  readonly unique?: boolean;
  /** Optional mutable name; defaults to id without prefix. */
  readonly name?: string;
}

export interface CheckDef {
  readonly id: string;
  readonly constraint: CheckConstraintIR;
  readonly name?: string;
}

export interface TableDef {
  readonly id: string;
  readonly fields: Readonly<Record<string, FieldBuilder>>;
  /**
   * Required non-empty list of field stable IDs forming the primary key.
   * Order is preserved into canonical IR (composite key column order).
   */
  readonly primaryKey: readonly string[];
  readonly indexes?: readonly IndexDef[];
  readonly checks?: readonly CheckDef[];
  /** @internal populated by table() */
  readonly _name: string;
}

/**
 * Declare a table with a mutable name and a stable id.
 * Field map keys are the mutable field names; each FieldBuilder carries the stable field id.
 * `primaryKey` is required — there is no implicit default key.
 */
export function table(name: string, def: Omit<TableDef, '_name'>): TableDef {
  assertIdentifier('name', name, `tables.${name}`);
  assertIdentifier('tableId', def.id, `tables.${name}.id`);
  if (!def.fields || typeof def.fields !== 'object') {
    throw new SchemaAuthoringError('table fields are required', `tables.${name}`);
  }
  if (!Array.isArray(def.primaryKey) || def.primaryKey.length === 0) {
    throw new SchemaAuthoringError(
      'table primaryKey is required (non-empty list of field ids)',
      `tables.${name}.primaryKey`,
    );
  }
  return { ...def, _name: name };
}

/** Re-export for constraint authoring helpers. */
export type { JsonValue };
