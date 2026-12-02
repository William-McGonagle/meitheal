import {
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  type BadgeVariant,
  type TableDensity,
  type UiNode,
} from '@meitheal/ui-protocol';
import { authoringError } from '../errors.js';
import { assertAuthoringKeys, assertSafeText, buildComponent, pickDefined } from './shared.js';

export interface TableColumn {
  readonly key: string;
  readonly header: string;
}

/** Scalar cell (1.0/1.1) or rich cell kind (1.2). */
export type TableCell =
  | string
  | number
  | boolean
  | null
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'badge'; readonly label: string; readonly variant?: BadgeVariant }
  | { readonly kind: 'link'; readonly href: string; readonly label: string };

export interface TableRow {
  /**
   * Explicit stable row key (unique per table).
   * Prefer this or {@link TableProps.rowKey} so diffs emit row-level patches.
   */
  readonly key?: string;
  readonly [column: string]: TableCell | undefined;
}

export interface TableProps {
  readonly id?: string;
  readonly caption: string;
  readonly columns: readonly TableColumn[];
  readonly rows: readonly TableRow[];
  /** Column key used as stable row identity (alternative to `rows[].key`). */
  readonly rowKey?: string;
  readonly density?: TableDensity;
}

function assertCell(cell: TableCell, path: string): TableCell {
  if (cell === null || typeof cell === 'number' || typeof cell === 'boolean') return cell;
  if (typeof cell === 'string') {
    return assertSafeText(cell, path, { required: false });
  }
  if (typeof cell !== 'object' || Array.isArray(cell)) {
    throw authoringError(`Invalid table cell at ${path}`);
  }
  if (cell.kind === 'text') {
    return {
      kind: 'text',
      value: assertSafeText(cell.value, `${path}.value`, { required: false }),
    };
  }
  if (cell.kind === 'badge') {
    return {
      kind: 'badge',
      label: assertSafeText(cell.label, `${path}.label`),
      ...(cell.variant !== undefined ? { variant: cell.variant } : {}),
    };
  }
  if (cell.kind === 'link') {
    return {
      kind: 'link',
      href: assertSafeText(cell.href, `${path}.href`),
      label: assertSafeText(cell.label, `${path}.label`),
    };
  }
  throw authoringError(`Unknown table cell kind at ${path}`);
}

/** Data table (leaf). Keyed rows enable row-level patches via `diffTrees`. */
export function Table(props: TableProps): UiNode {
  assertAuthoringKeys(props, ['caption', 'columns', 'rows', 'rowKey', 'density'], 'Table');
  if (props.columns.length === 0 || props.columns.length > MAX_TABLE_COLUMNS) {
    throw authoringError(`Table columns must be 1..${MAX_TABLE_COLUMNS}`);
  }
  if (props.rows.length > MAX_TABLE_ROWS) {
    throw authoringError(`Table rows exceed ${MAX_TABLE_ROWS}`);
  }

  if (props.rowKey !== undefined) {
    if (!props.columns.some((c) => c.key === props.rowKey)) {
      throw authoringError(`Table rowKey "${props.rowKey}" is not a column key`);
    }
  }

  const columns = props.columns.map((c) => ({
    key: c.key,
    header: assertSafeText(c.header, 'column.header'),
  }));

  const seen = new Set<string>();
  const rows = props.rows.map((row, index) => {
    const out: Record<string, TableCell> = {};
    if (row.key !== undefined) {
      out['key'] = assertSafeText(row.key, 'row.key', { max: 64 });
    }
    for (const col of columns) {
      const cell = row[col.key];
      if (cell === undefined) {
        out[col.key] = null;
        continue;
      }
      out[col.key] = assertCell(cell, `row.${col.key}`);
    }

    const identity =
      props.rowKey !== undefined
        ? out[props.rowKey]
        : out['key'] !== undefined
          ? out['key']
          : undefined;
    if (identity !== undefined && identity !== null && typeof identity !== 'object') {
      const keyStr = String(identity);
      if (seen.has(keyStr)) {
        throw authoringError(`Duplicate table row key "${keyStr}" at index ${index}`);
      }
      seen.add(keyStr);
    } else if (identity !== undefined && identity !== null && typeof identity === 'object') {
      throw authoringError(`Table row key at index ${index} must be a scalar`);
    }
    return out;
  });

  return buildComponent(
    'Table',
    pickDefined({
      caption: assertSafeText(props.caption, 'caption'),
      columns,
      rows,
      rowKey: props.rowKey,
      density: props.density,
    }),
    props.id !== undefined ? { id: props.id } : {},
  );
}
