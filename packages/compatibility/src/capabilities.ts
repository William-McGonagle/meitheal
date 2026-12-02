import type { FieldMapping, MappingCapabilities } from './types.js';
import { scalarKey } from './wire-value.js';
import { castWritable } from './casts.js';

/**
 * Infer inverse capabilities from a mapping expression.
 *
 * Map write rule: writable iff every consumer (`to`) value appears exactly once
 * among cases (injective write inverse). A `default` only affects reads — it does
 * not create a write target. Sorting through a value map is rejected (not
 * order-preserving in general). Filtering through a map is allowed (eq/in rewrite).
 */
export function inferCapabilities(mapping: FieldMapping): MappingCapabilities {
  switch (mapping.kind) {
    case 'field':
      return { readable: true, writable: true, filterable: true, sortable: true };
    case 'cast':
      return {
        readable: true,
        writable: castWritable(mapping.from, mapping.to),
        filterable: true,
        sortable: true,
      };
    case 'constant':
      // Constant fields are readable; not writable (nowhere to store);
      // filterable (folds to true/false); not sortable (no physical order key).
      return { readable: true, writable: false, filterable: true, sortable: false };
    case 'map': {
      const toCounts = new Map<string, number>();
      for (const c of mapping.cases) {
        const k = scalarKey(c.to);
        toCounts.set(k, (toCounts.get(k) ?? 0) + 1);
      }
      let bijective = true;
      for (const n of toCounts.values()) {
        if (n !== 1) {
          bijective = false;
          break;
        }
      }
      // Also require unique `from` values
      const fromKeys = new Set(mapping.cases.map((c) => scalarKey(c.from)));
      if (fromKeys.size !== mapping.cases.length) bijective = false;

      return {
        readable: true,
        writable: bijective,
        filterable: true,
        sortable: false,
      };
    }
    case 'default':
      // null-coalesce: readable, writable (write always sends the consumer value
      // through to physical — default only applies on null read), filterable for
      // eq/in/isNull with care, sortable on the physical field.
      return { readable: true, writable: true, filterable: true, sortable: true };
    case 'coalesce':
      // First non-null among physical fields. Readable; not writable (ambiguous);
      // not filterable/sortable exactly onto one field without approximation.
      return { readable: true, writable: false, filterable: false, sortable: false };
  }
}

/** Physical field IDs consulted by a mapping (for permission lineage). */
export function physicalFieldsOf(mapping: FieldMapping): string[] {
  switch (mapping.kind) {
    case 'field':
    case 'cast':
    case 'default':
    case 'map':
      return [mapping.physicalFieldId];
    case 'constant':
      return [];
    case 'coalesce':
      return [...mapping.physicalFieldIds];
  }
}
