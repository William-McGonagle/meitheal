import type { FieldIR, SchemaIR, TableIR } from '@meitheal/schema';
import { adapterIrSchema } from './ir-schema.js';
import { isAllowedCast } from './casts.js';
import { inferCapabilities, physicalFieldsOf } from './capabilities.js';
import type {
  AdapterDiagnostic,
  AdapterIR,
  FieldMapping,
  MappingCapabilities,
  ValidateAdapterResult,
} from './types.js';
import { scalarKey } from './wire-value.js';
import { MAX_ADAPTER_FIELDS_PER_TABLE, MAX_MAP_CASES } from './limits.js';

function diag(
  code: string,
  path: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): AdapterDiagnostic {
  return { code, path, message, severity };
}

function tableById(schema: SchemaIR, id: string): TableIR | undefined {
  return schema.tables.find((t) => t.id === id);
}

function fieldById(table: TableIR, id: string): FieldIR | undefined {
  return table.fields.find((f) => f.id === id);
}

function capsEqual(a: MappingCapabilities, b: MappingCapabilities): boolean {
  return (
    a.readable === b.readable &&
    a.writable === b.writable &&
    a.filterable === b.filterable &&
    a.sortable === b.sortable
  );
}

function validateMappingTypes(
  mapping: FieldMapping,
  consumerField: FieldIR,
  physicalTable: TableIR,
  path: string,
  diagnostics: AdapterDiagnostic[],
): void {
  const physIds = physicalFieldsOf(mapping);
  for (const pid of physIds) {
    if (!fieldById(physicalTable, pid)) {
      diagnostics.push(
        diag('UNKNOWN_PHYSICAL_FIELD', `${path}.mapping`, `unknown physical field "${pid}"`),
      );
    }
  }

  switch (mapping.kind) {
    case 'field': {
      const pf = fieldById(physicalTable, mapping.physicalFieldId);
      if (!pf) break;
      if (pf.type.kind !== consumerField.type.kind) {
        // Allow enum with same values
        if (
          pf.type.kind === 'enum' &&
          consumerField.type.kind === 'enum' &&
          pf.type.values.join('\0') === consumerField.type.values.join('\0')
        ) {
          break;
        }
        if (pf.type.kind === 'decimal' && consumerField.type.kind === 'decimal') {
          if (
            pf.type.precision === consumerField.type.precision &&
            pf.type.scale === consumerField.type.scale
          ) {
            break;
          }
        }
        diagnostics.push(
          diag(
            'TYPE_INCOMPATIBLE',
            path,
            `identity mapping requires identical types; consumer=${consumerField.type.kind} physical=${pf.type.kind} — use cast or map`,
          ),
        );
      } else if (
        consumerField.type.kind === 'enum' &&
        pf.type.kind === 'enum' &&
        consumerField.type.values.join('\0') !== pf.type.values.join('\0')
      ) {
        diagnostics.push(
          diag(
            'ENUM_MISMATCH',
            path,
            `enum values differ; identity mapping rejected — supply an explicit map`,
          ),
        );
      } else if (
        consumerField.type.kind === 'decimal' &&
        pf.type.kind === 'decimal' &&
        (consumerField.type.precision !== pf.type.precision ||
          consumerField.type.scale !== pf.type.scale)
      ) {
        diagnostics.push(
          diag('TYPE_INCOMPATIBLE', path, `decimal precision/scale differ; use cast for widenings`),
        );
      }
      break;
    }
    case 'cast': {
      const pf = fieldById(physicalTable, mapping.physicalFieldId);
      if (!pf) break;
      if (!isAllowedCast(consumerField.type, pf.type, mapping.from, mapping.to)) {
        diagnostics.push(
          diag(
            'CAST_NOT_LOSSLESS',
            path,
            `cast ${mapping.from}→${mapping.to} is not a proven lossless conversion for these field types`,
          ),
        );
      }
      break;
    }
    case 'map': {
      if (mapping.cases.length > MAX_MAP_CASES) {
        diagnostics.push(diag('MAP_TOO_LARGE', path, `map cases exceed max ${MAX_MAP_CASES}`));
      }
      const fromKeys = new Set<string>();
      for (const c of mapping.cases) {
        const fk = scalarKey(c.from);
        if (fromKeys.has(fk)) {
          diagnostics.push(
            diag('DUPLICATE_MAP_CASE', `${path}.cases`, `duplicate physical (from) value ${fk}`),
          );
        }
        fromKeys.add(fk);
      }
      const inferred = inferCapabilities(mapping);
      if (!inferred.writable) {
        // Informational when capabilities claim writable incorrectly — checked below
      }
      break;
    }
    case 'constant':
    case 'default':
    case 'coalesce':
      break;
  }
}

/**
 * Validate an adapter against consumer and physical SchemaIR.
 * Returns **all** diagnostics (does not stop at first error).
 */
export function validateAdapterIR(
  adapterInput: unknown,
  consumerSchema: SchemaIR,
  physicalSchema: SchemaIR,
): ValidateAdapterResult {
  const diagnostics: AdapterDiagnostic[] = [];

  const parsed = adapterIrSchema.safeParse(adapterInput);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      diagnostics.push(
        diag('ADAPTER_SCHEMA_INVALID', issue.path.join('.') || '(root)', issue.message),
      );
    }
    return { ok: false, diagnostics };
  }
  const adapter: AdapterIR = parsed.data;

  if (adapter.consumerSchema.id !== consumerSchema.id) {
    diagnostics.push(
      diag(
        'CONSUMER_SCHEMA_ID_MISMATCH',
        'consumerSchema.id',
        `adapter consumer id "${adapter.consumerSchema.id}" !== schema "${consumerSchema.id}"`,
      ),
    );
  }
  if (adapter.consumerSchema.version !== consumerSchema.version) {
    diagnostics.push(
      diag(
        'CONSUMER_SCHEMA_VERSION_MISMATCH',
        'consumerSchema.version',
        `adapter consumer version "${adapter.consumerSchema.version}" !== schema "${consumerSchema.version}"`,
      ),
    );
  }
  if (adapter.physicalSchema.id !== physicalSchema.id) {
    diagnostics.push(
      diag(
        'PHYSICAL_SCHEMA_ID_MISMATCH',
        'physicalSchema.id',
        `adapter physical id "${adapter.physicalSchema.id}" !== schema "${physicalSchema.id}"`,
      ),
    );
  }
  if (adapter.physicalSchema.version !== physicalSchema.version) {
    diagnostics.push(
      diag(
        'PHYSICAL_SCHEMA_VERSION_MISMATCH',
        'physicalSchema.version',
        `adapter physical version "${adapter.physicalSchema.version}" !== schema "${physicalSchema.version}"`,
      ),
    );
  }

  const seenConsumerTables = new Set<string>();
  const seenPhysicalTables = new Set<string>();

  for (let ti = 0; ti < adapter.tables.length; ti++) {
    const table = adapter.tables[ti]!;
    const tPath = `tables[${ti}]`;

    if (seenConsumerTables.has(table.consumerTableId)) {
      diagnostics.push(
        diag(
          'DUPLICATE_CONSUMER_TABLE',
          tPath,
          `duplicate consumer table mapping for "${table.consumerTableId}"`,
        ),
      );
    }
    seenConsumerTables.add(table.consumerTableId);

    if (seenPhysicalTables.has(table.physicalTableId)) {
      diagnostics.push(
        diag(
          'DUPLICATE_PHYSICAL_TABLE',
          tPath,
          `duplicate physical table mapping for "${table.physicalTableId}"`,
          'warning',
        ),
      );
    }
    seenPhysicalTables.add(table.physicalTableId);

    const consumerTable = tableById(consumerSchema, table.consumerTableId);
    const physicalTable = tableById(physicalSchema, table.physicalTableId);

    if (!consumerTable) {
      diagnostics.push(
        diag(
          'UNKNOWN_CONSUMER_TABLE',
          `${tPath}.consumerTableId`,
          `unknown consumer table "${table.consumerTableId}"`,
        ),
      );
    }
    if (!physicalTable) {
      diagnostics.push(
        diag(
          'UNKNOWN_PHYSICAL_TABLE',
          `${tPath}.physicalTableId`,
          `unknown physical table "${table.physicalTableId}"`,
        ),
      );
    }

    if (table.fields.length > MAX_ADAPTER_FIELDS_PER_TABLE) {
      diagnostics.push(
        diag(
          'TOO_MANY_FIELDS',
          `${tPath}.fields`,
          `field mappings exceed max ${MAX_ADAPTER_FIELDS_PER_TABLE}`,
        ),
      );
    }

    const seenConsumerFields = new Set<string>();
    const mappedConsumerIds = new Set<string>();

    for (let fi = 0; fi < table.fields.length; fi++) {
      const entry = table.fields[fi]!;
      const fPath = `${tPath}.fields[${fi}]`;

      if (seenConsumerFields.has(entry.consumerFieldId)) {
        diagnostics.push(
          diag(
            'DUPLICATE_CONSUMER_FIELD',
            fPath,
            `duplicate mapping for consumer field "${entry.consumerFieldId}"`,
          ),
        );
      }
      seenConsumerFields.add(entry.consumerFieldId);
      mappedConsumerIds.add(entry.consumerFieldId);

      const consumerField = consumerTable
        ? fieldById(consumerTable, entry.consumerFieldId)
        : undefined;
      if (consumerTable && !consumerField) {
        diagnostics.push(
          diag(
            'UNKNOWN_CONSUMER_FIELD',
            `${fPath}.consumerFieldId`,
            `unknown consumer field "${entry.consumerFieldId}"`,
          ),
        );
      }

      if (physicalTable) {
        if (consumerField) {
          validateMappingTypes(entry.mapping, consumerField, physicalTable, fPath, diagnostics);
        } else {
          for (const pid of physicalFieldsOf(entry.mapping)) {
            if (!fieldById(physicalTable, pid)) {
              diagnostics.push(
                diag(
                  'UNKNOWN_PHYSICAL_FIELD',
                  `${fPath}.mapping`,
                  `unknown physical field "${pid}"`,
                ),
              );
            }
          }
        }
      }

      const inferred = inferCapabilities(entry.mapping);
      if (!capsEqual(entry.capabilities, inferred)) {
        // Allow declared capabilities to be *stricter* (disable a capability)
        // but not looser than inferred.
        if (
          (entry.capabilities.readable && !inferred.readable) ||
          (entry.capabilities.writable && !inferred.writable) ||
          (entry.capabilities.filterable && !inferred.filterable) ||
          (entry.capabilities.sortable && !inferred.sortable)
        ) {
          diagnostics.push(
            diag(
              'CAPABILITY_OVERCLAIM',
              `${fPath}.capabilities`,
              `capabilities claim more than the mapping supports (inferred readable=${inferred.readable} writable=${inferred.writable} filterable=${inferred.filterable} sortable=${inferred.sortable})`,
            ),
          );
        }
      }

      // Non-bijective write maps
      if (entry.mapping.kind === 'map' && entry.capabilities.writable) {
        const toCounts = new Map<string, number>();
        for (const c of entry.mapping.cases) {
          const k = scalarKey(c.to);
          toCounts.set(k, (toCounts.get(k) ?? 0) + 1);
        }
        for (const [k, n] of toCounts) {
          if (n > 1) {
            diagnostics.push(
              diag(
                'NON_BIJECTIVE_WRITE_MAP',
                `${fPath}.mapping`,
                `write map is not bijective: consumer value ${k} has ${n} physical sources`,
              ),
            );
          }
        }
      }
    }

    // Every consumer field should be mapped (warning if missing — derive fills these)
    if (consumerTable) {
      for (const cf of consumerTable.fields) {
        if (!mappedConsumerIds.has(cf.id)) {
          diagnostics.push(
            diag(
              'UNMAPPED_CONSUMER_FIELD',
              `${tPath}.fields`,
              `consumer field "${cf.id}" has no mapping`,
              'warning',
            ),
          );
        }
      }

      // Required physical fields the consumer cannot supply on CREATE:
      // physical fields that are non-nullable, have no default, are not covered by
      // any writable mapping, and are not the same stable id as a mapped field.
      if (physicalTable) {
        const coveredPhysical = new Set<string>();
        for (const entry of table.fields) {
          if (!entry.capabilities.writable) continue;
          for (const pid of physicalFieldsOf(entry.mapping)) {
            coveredPhysical.add(pid);
          }
        }
        for (const pf of physicalTable.fields) {
          if (pf.nullable || pf.default !== undefined) continue;
          if (coveredPhysical.has(pf.id)) continue;
          // Primary key often supplied via identity mapping
          diagnostics.push(
            diag(
              'REQUIRED_PHYSICAL_UNCOVERED',
              `${tPath}`,
              `required physical field "${pf.id}" (${pf.name}) is not nullable, has no default, and is not covered by a writable consumer mapping`,
            ),
          );
        }
      }
    }
  }

  const ok = diagnostics.every((d) => d.severity !== 'error');
  return { ok, diagnostics };
}
