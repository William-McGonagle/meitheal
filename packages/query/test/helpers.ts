import type { FieldView, SchemaView } from '../src/index.js';

function field(
  wireType: FieldView['wireType'],
  opts: Partial<Omit<FieldView, 'wireType'>> = {},
): FieldView {
  return {
    wireType,
    nullable: opts.nullable ?? false,
    primaryKey: opts.primaryKey ?? false,
    filterable: opts.filterable ?? true,
    sortable: opts.sortable ?? true,
  };
}

/** Shared schema view for tests. */
export function customerSchemaView(): SchemaView {
  return {
    tables: {
      tbl_customers: {
        fields: {
          fld_id: field('uuid', { primaryKey: true }),
          fld_name: field('text'),
          fld_age: field('integer', { nullable: true }),
          fld_balance: field('decimal'),
          fld_active: field('boolean'),
          fld_created: field('timestamp'),
          fld_meta: field('json', { filterable: false, sortable: false }),
          fld_notes: field('text', { nullable: true }),
          fld_bigint: field('bigint'),
        },
      },
    },
  };
}
