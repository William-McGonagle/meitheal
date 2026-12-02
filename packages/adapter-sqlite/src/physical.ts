import type { ValueType } from './value-codecs.js';

/**
 * Physical mapping of a published schema onto one SQLite database generation.
 *
 * Contract (shared by the DDL compiler, the query compiler and the data gateway):
 *  - physical table name  = `<tableId>_g<generation>`   (e.g. `tbl_customer_g1`)
 *  - physical column name = the stable field ID          (e.g. `fld_name`)
 *  - every table also has the system column {@link REVISION_COLUMN} (INTEGER NOT NULL, starts at 1, +1 per write)
 * Names are derived only from validated stable IDs, never from user-chosen display names, so they are always
 * safe identifiers; they are still quoted with `quoteIdentifier` everywhere they reach SQL.
 */
export const REVISION_COLUMN = '_platform_rev';

export interface PhysicalField {
  readonly fieldId: string;
  /** Physical column name (== fieldId). */
  readonly column: string;
  readonly type: ValueType;
  readonly nullable: boolean;
  readonly unique: boolean;
}

export interface PhysicalTable {
  readonly tableId: string;
  /** Physical table name including the generation suffix. */
  readonly table: string;
  /** Field IDs in canonical (sorted) order. */
  readonly fieldOrder: readonly string[];
  readonly fields: Readonly<Record<string, PhysicalField>>;
  /** Primary-key field IDs (non-empty), in declaration order of the key. */
  readonly primaryKey: readonly string[];
}

export interface PhysicalSchema {
  readonly schemaId: string;
  readonly version: string;
  readonly generation: number;
  readonly tables: Readonly<Record<string, PhysicalTable>>;
}

export const physicalTableName = (tableId: string, generation: number): string =>
  `${tableId}_g${generation}`;
