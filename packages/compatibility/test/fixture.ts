import { canonicalizeSchema, defineSchema, table, t, type SchemaIR } from '@meitheal/schema';
import { deriveAdapter, type AdapterIR, type ExplicitMappings } from '../src/index.js';

/**
 * Mandatory Phase 05.08 fixture.
 *
 * v1 customer: { id, name, active: boolean }
 * v2 customer: { id, companyName, status: enum, industry?: text }
 *
 * Stable IDs:
 * - tbl_customer
 * - fld_id
 * - fld_name  (renamed name → companyName; automatic)
 * - fld_active → replaced semantically by fld_status (explicit map)
 * - fld_status (new)
 * - fld_industry (nullable addition; automatic for reads/writes)
 */

export function schemaV1(): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version: '1.0.0',
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
            name: t.text({ id: 'fld_name' }),
            active: t.boolean({ id: 'fld_active' }),
          },
        }),
      },
    }),
  );
}

export function schemaV2(): SchemaIR {
  return canonicalizeSchema(
    defineSchema({
      id: 'crm.customers',
      version: '2.0.0',
      tables: {
        customers: table('customers', {
          id: 'tbl_customer',
          primaryKey: ['fld_id'],
          fields: {
            id: t.uuid({ id: 'fld_id' }).unique().default('uuid'),
            companyName: t.text({ id: 'fld_name' }),
            status: t.enum({
              id: 'fld_status',
              values: ['active', 'inactive', 'suspended'],
            }),
            industry: t.text({ id: 'fld_industry' }).nullable(),
          },
        }),
      },
    }),
  );
}

/**
 * Explicit mapping for fld_active ↔ fld_status.
 *
 * Read: active↔'active', inactive↔false; default false so 'suspended'→false.
 * Write: bijective on cases only — true→'active', false→'inactive'.
 * Patches that omit `active` leave status untouched.
 */
export const activeStatusExplicit: ExplicitMappings = {
  fields: [
    {
      consumerTableId: 'tbl_customer',
      consumerFieldId: 'fld_active',
      mapping: {
        kind: 'map',
        physicalFieldId: 'fld_status',
        cases: [
          { from: { type: 'text', value: 'active' }, to: { type: 'boolean', value: true } },
          { from: { type: 'text', value: 'inactive' }, to: { type: 'boolean', value: false } },
        ],
        default: { type: 'boolean', value: false },
      },
    },
  ],
};

export function fixtureAdapter(): AdapterIR {
  const result = deriveAdapter(schemaV1(), schemaV2(), { mappings: activeStatusExplicit });
  if (!result.adapter) {
    throw new Error(
      `fixture adapter derivation failed: ${JSON.stringify(result.diagnostics)} required=${JSON.stringify(result.requiredMappings)}`,
    );
  }
  return result.adapter;
}
