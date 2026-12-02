import { freezeDeep } from '@meitheal/schema';
import { adapterIrSchema } from './ir-schema.js';
import type {
  AdapterIR,
  AdapterFieldEntry,
  AdapterTableEntry,
  FieldMapping,
  MapCase,
} from './types.js';
import { scalarKey } from './wire-value.js';

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortCases(cases: readonly MapCase[]): MapCase[] {
  return [...cases].sort((a, b) => cmpStr(scalarKey(a.from), scalarKey(b.from)));
}

function canonicalizeMapping(m: FieldMapping): FieldMapping {
  switch (m.kind) {
    case 'field':
      return { kind: 'field', physicalFieldId: m.physicalFieldId };
    case 'cast':
      return {
        kind: 'cast',
        physicalFieldId: m.physicalFieldId,
        from: m.from,
        to: m.to,
      };
    case 'constant':
      return { kind: 'constant', value: m.value };
    case 'map': {
      const sorted = sortCases(m.cases);
      if (m.default !== undefined) {
        return {
          kind: 'map',
          physicalFieldId: m.physicalFieldId,
          cases: sorted,
          default: m.default,
        };
      }
      return {
        kind: 'map',
        physicalFieldId: m.physicalFieldId,
        cases: sorted,
      };
    }
    case 'default':
      return {
        kind: 'default',
        physicalFieldId: m.physicalFieldId,
        value: m.value,
      };
    case 'coalesce':
      return {
        kind: 'coalesce',
        physicalFieldIds: [...m.physicalFieldIds],
      };
  }
}

function canonicalizeField(f: AdapterFieldEntry): AdapterFieldEntry {
  return {
    consumerFieldId: f.consumerFieldId,
    mapping: canonicalizeMapping(f.mapping),
    capabilities: {
      readable: f.capabilities.readable,
      writable: f.capabilities.writable,
      filterable: f.capabilities.filterable,
      sortable: f.capabilities.sortable,
    },
  };
}

function canonicalizeTable(t: AdapterTableEntry): AdapterTableEntry {
  const fields = [...t.fields]
    .map(canonicalizeField)
    .sort((a, b) => cmpStr(a.consumerFieldId, b.consumerFieldId));
  return {
    consumerTableId: t.consumerTableId,
    physicalTableId: t.physicalTableId,
    fields,
  };
}

/**
 * Parse, normalize (sort tables/fields/map-cases), and deep-freeze an AdapterIR.
 * Equal semantic adapters canonicalize to identical structures (and digests).
 */
export function canonicalizeAdapter(input: unknown): AdapterIR {
  const parsed = adapterIrSchema.parse(input);
  const tables = [...parsed.tables]
    .map(canonicalizeTable)
    .sort((a, b) => cmpStr(a.consumerTableId, b.consumerTableId));

  const consumerSchema =
    parsed.consumerSchema.digest !== undefined
      ? {
          id: parsed.consumerSchema.id,
          version: parsed.consumerSchema.version,
          digest: parsed.consumerSchema.digest,
        }
      : { id: parsed.consumerSchema.id, version: parsed.consumerSchema.version };

  const physicalSchema =
    parsed.physicalSchema.digest !== undefined
      ? {
          id: parsed.physicalSchema.id,
          version: parsed.physicalSchema.version,
          digest: parsed.physicalSchema.digest,
        }
      : { id: parsed.physicalSchema.id, version: parsed.physicalSchema.version };

  const ir: AdapterIR = {
    irVersion: parsed.irVersion,
    consumerSchema,
    physicalSchema,
    tables,
  };
  return freezeDeep(ir);
}
