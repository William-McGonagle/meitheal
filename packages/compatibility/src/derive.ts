import type { FieldIR, FieldTypeIR, SchemaIR, TableIR } from '@meitheal/schema';
import { ADAPTER_IR_VERSION } from './limits.js';
import { inferCapabilities } from './capabilities.js';
import { losslessCast } from './casts.js';
import { canonicalizeAdapter } from './canonicalize.js';
import { explicitMappingsSchema } from './ir-schema.js';
import { validateAdapterIR } from './validate.js';
import { physicalFieldsOf } from './capabilities.js';
import type {
  AdapterDiagnostic,
  AdapterFieldEntry,
  AdapterIR,
  AdapterTableEntry,
  DeriveAdapterResult,
  ExplicitMappings,
  FieldMapping,
  RequiredMapping,
} from './types.js';

function typeKey(t: FieldTypeIR): string {
  if (t.kind === 'decimal') return `decimal:${t.precision},${t.scale}`;
  if (t.kind === 'enum') return `enum:${t.values.join('\0')}`;
  return t.kind;
}

function typesCompatibleIdentity(a: FieldTypeIR, b: FieldTypeIR): boolean {
  return typeKey(a) === typeKey(b);
}

function isBooleanEnumSwap(consumer: FieldTypeIR, physical: FieldTypeIR): boolean {
  return (
    (consumer.kind === 'boolean' && physical.kind === 'enum') ||
    (consumer.kind === 'enum' && physical.kind === 'boolean')
  );
}

function enumChanged(a: FieldTypeIR, b: FieldTypeIR): boolean {
  if (a.kind !== 'enum' || b.kind !== 'enum') return false;
  return typeKey(a) !== typeKey(b);
}

function entryFor(consumerFieldId: string, mapping: FieldMapping): AdapterFieldEntry {
  return {
    consumerFieldId,
    mapping,
    capabilities: inferCapabilities(mapping),
  };
}

function findExplicit(
  explicit: ExplicitMappings | undefined,
  tableId: string,
  fieldId: string,
): FieldMapping | undefined {
  if (!explicit) return undefined;
  for (const f of explicit.fields) {
    if (f.consumerTableId === tableId && f.consumerFieldId === fieldId) {
      return f.mapping;
    }
  }
  return undefined;
}

function deriveField(
  consumerTable: TableIR,
  physicalTable: TableIR,
  consumerField: FieldIR,
  explicit: ExplicitMappings | undefined,
  required: RequiredMapping[],
  diagnostics: AdapterDiagnostic[],
): AdapterFieldEntry | undefined {
  const path = `tables.${consumerTable.id}.fields.${consumerField.id}`;
  const expl = findExplicit(explicit, consumerTable.id, consumerField.id);
  if (expl) {
    return entryFor(consumerField.id, expl);
  }

  const physicalField = physicalTable.fields.find((f) => f.id === consumerField.id);

  if (!physicalField) {
    required.push({
      consumerTableId: consumerTable.id,
      consumerFieldId: consumerField.id,
      code: 'FIELD_REMOVED',
      reason: `consumer field "${consumerField.id}" has no physical counterpart — supply an explicit mapping (constant, coalesce, or map)`,
    });
    diagnostics.push({
      code: 'FIELD_REMOVED',
      path,
      message: `consumer field "${consumerField.id}" removed from physical schema`,
      severity: 'error',
    });
    return undefined;
  }

  // Same stable id — rename is automatic (names ignored)
  if (typesCompatibleIdentity(consumerField.type, physicalField.type)) {
    return entryFor(consumerField.id, {
      kind: 'field',
      physicalFieldId: physicalField.id,
    });
  }

  if (isBooleanEnumSwap(consumerField.type, physicalField.type)) {
    required.push({
      consumerTableId: consumerTable.id,
      consumerFieldId: consumerField.id,
      code: 'BOOLEAN_ENUM_MAPPING',
      reason: `boolean↔enum change on "${consumerField.id}" requires an explicit value map`,
    });
    diagnostics.push({
      code: 'BOOLEAN_ENUM_MAPPING',
      path,
      message: `boolean↔enum requires explicit mapping`,
      severity: 'error',
    });
    return undefined;
  }

  if (enumChanged(consumerField.type, physicalField.type)) {
    required.push({
      consumerTableId: consumerTable.id,
      consumerFieldId: consumerField.id,
      code: 'ENUM_CHANGE',
      reason: `enum value change on "${consumerField.id}" requires an explicit map`,
    });
    diagnostics.push({
      code: 'ENUM_CHANGE',
      path,
      message: `enum values changed — explicit map required`,
      severity: 'error',
    });
    return undefined;
  }

  const cast = losslessCast(consumerField.type, physicalField.type);
  if (cast) {
    return entryFor(consumerField.id, {
      kind: 'cast',
      physicalFieldId: physicalField.id,
      from: cast.from,
      to: cast.to,
    });
  }

  required.push({
    consumerTableId: consumerTable.id,
    consumerFieldId: consumerField.id,
    code: 'LOSSY_TYPE_CHANGE',
    reason: `type change ${consumerField.type.kind}→${physicalField.type.kind} on "${consumerField.id}" is not a proven lossless conversion — supply an explicit mapping`,
  });
  diagnostics.push({
    code: 'LOSSY_TYPE_CHANGE',
    path,
    message: `lossy or unsupported type change ${consumerField.type.kind}→${physicalField.type.kind}`,
    severity: 'error',
  });
  return undefined;
}

/**
 * Derive a bounded AdapterIR from consumer (old) and physical (new) SchemaIR.
 *
 * Automatic: identity by stable id (renames), proven lossless casts, and
 * awareness that nullable physical additions need no consumer mapping.
 *
 * Requires explicit mappings for: enum changes, boolean↔enum, lossy types,
 * removed fields, changed primary keys.
 */
export function deriveAdapter(
  consumerIR: SchemaIR,
  physicalIR: SchemaIR,
  options?: { mappings?: ExplicitMappings },
): DeriveAdapterResult {
  const diagnostics: AdapterDiagnostic[] = [];
  const requiredMappings: RequiredMapping[] = [];

  let explicit: ExplicitMappings | undefined;
  if (options?.mappings !== undefined) {
    const parsed = explicitMappingsSchema.safeParse(options.mappings);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        diagnostics.push({
          code: 'EXPLICIT_MAPPINGS_INVALID',
          path: issue.path.join('.') || 'mappings',
          message: issue.message,
          severity: 'error',
        });
      }
      return { diagnostics, requiredMappings };
    }
    explicit = parsed.data;

    // Reject unknown keys / prototype pollution style by relying on Zod .strict();
    // also reject duplicate explicit entries.
    const seen = new Set<string>();
    for (const f of explicit.fields) {
      const key = `${f.consumerTableId}\0${f.consumerFieldId}`;
      if (seen.has(key)) {
        diagnostics.push({
          code: 'DUPLICATE_EXPLICIT_MAPPING',
          path: `mappings.fields`,
          message: `duplicate explicit mapping for ${f.consumerTableId}.${f.consumerFieldId}`,
          severity: 'error',
        });
      }
      seen.add(key);
    }
    if (diagnostics.some((d) => d.severity === 'error')) {
      return { diagnostics, requiredMappings };
    }
  }

  if (consumerIR.id !== physicalIR.id) {
    diagnostics.push({
      code: 'SCHEMA_ID_MISMATCH',
      path: 'id',
      message: `consumer schema id "${consumerIR.id}" !== physical "${physicalIR.id}"`,
      severity: 'error',
    });
  }

  const tables: AdapterTableEntry[] = [];
  const consumerTables = new Map(consumerIR.tables.map((t) => [t.id, t]));
  const physicalTables = new Map(physicalIR.tables.map((t) => [t.id, t]));

  for (const consumerTable of consumerIR.tables) {
    const physicalTable = physicalTables.get(consumerTable.id);
    if (!physicalTable) {
      requiredMappings.push({
        consumerTableId: consumerTable.id,
        consumerFieldId: '*',
        code: 'TABLE_REMOVED',
        reason: `consumer table "${consumerTable.id}" has no physical counterpart`,
      });
      diagnostics.push({
        code: 'TABLE_REMOVED',
        path: `tables.${consumerTable.id}`,
        message: `table removed from physical schema`,
        severity: 'error',
      });
      continue;
    }

    // Primary key change requires explicit handling
    const pkEqual =
      consumerTable.primaryKey.length === physicalTable.primaryKey.length &&
      consumerTable.primaryKey.every((id, i) => id === physicalTable.primaryKey[i]);
    if (!pkEqual) {
      requiredMappings.push({
        consumerTableId: consumerTable.id,
        consumerFieldId: '*primaryKey*',
        code: 'PRIMARY_KEY_CHANGED',
        reason: `primary key changed on "${consumerTable.id}" — cannot auto-derive`,
      });
      diagnostics.push({
        code: 'PRIMARY_KEY_CHANGED',
        path: `tables.${consumerTable.id}.primaryKey`,
        message: `primary key changed [${consumerTable.primaryKey.join(',')}] → [${physicalTable.primaryKey.join(',')}]`,
        severity: 'error',
      });
    }

    const fields: AdapterFieldEntry[] = [];
    for (const cf of consumerTable.fields) {
      const entry = deriveField(
        consumerTable,
        physicalTable,
        cf,
        explicit,
        requiredMappings,
        diagnostics,
      );
      if (entry) fields.push(entry);
    }

    // Physical fields covered by writable consumer mappings (incl. explicit maps
    // onto a new physical id such as boolean→status).
    const coveredPhysical = new Set<string>();
    for (const entry of fields) {
      if (!entry.capabilities.writable) continue;
      for (const pid of physicalFieldsOf(entry.mapping)) {
        coveredPhysical.add(pid);
      }
    }

    // Physical-only fields: nullable additions are automatic for reads (consumer
    // simply does not see them). For writes they must be nullable, have a default,
    // or be covered by a writable mapping from some consumer field.
    for (const pf of physicalTable.fields) {
      if (consumerTable.fields.some((c) => c.id === pf.id)) continue;
      if (coveredPhysical.has(pf.id)) continue;
      if (!pf.nullable && pf.default === undefined) {
        requiredMappings.push({
          consumerTableId: consumerTable.id,
          consumerFieldId: pf.id,
          code: 'REQUIRED_PHYSICAL_ADDITION',
          reason: `physical field "${pf.id}" was added as required without default — old clients cannot supply it; make it nullable/defaulted or provide a write mapping`,
        });
        diagnostics.push({
          code: 'REQUIRED_PHYSICAL_ADDITION',
          path: `tables.${consumerTable.id}.fields.${pf.id}`,
          message: `required physical addition "${pf.id}" needs nullable/default or explicit mapping`,
          severity: 'error',
        });
      }
    }

    tables.push({
      consumerTableId: consumerTable.id,
      physicalTableId: physicalTable.id,
      fields,
    });
  }

  // Explicit mappings for unknown consumer tables/fields
  if (explicit) {
    for (const f of explicit.fields) {
      if (!consumerTables.has(f.consumerTableId)) {
        diagnostics.push({
          code: 'EXPLICIT_UNKNOWN_TABLE',
          path: `mappings.${f.consumerTableId}`,
          message: `explicit mapping references unknown consumer table "${f.consumerTableId}"`,
          severity: 'error',
        });
      }
    }
  }

  if (requiredMappings.length > 0 || diagnostics.some((d) => d.severity === 'error')) {
    // Still attempt to build a partial adapter only when every consumer field is mapped
    const incomplete = tables.some((t) => {
      const ct = consumerTables.get(t.consumerTableId);
      return ct !== undefined && t.fields.length !== ct.fields.length;
    });
    if (incomplete || diagnostics.some((d) => d.severity === 'error')) {
      return { diagnostics, requiredMappings };
    }
  }

  const adapterRaw: AdapterIR = {
    irVersion: ADAPTER_IR_VERSION,
    consumerSchema: { id: consumerIR.id, version: consumerIR.version },
    physicalSchema: { id: physicalIR.id, version: physicalIR.version },
    tables,
  };

  const adapter = canonicalizeAdapter(adapterRaw);
  const validation = validateAdapterIR(adapter, consumerIR, physicalIR);
  const allDiags = [...diagnostics, ...validation.diagnostics];
  // Deduplicate by code+path+message
  const seen = new Set<string>();
  const merged: AdapterDiagnostic[] = [];
  for (const d of allDiags) {
    const k = `${d.code}\0${d.path}\0${d.message}`;
    if (seen.has(k)) continue;
    seen.add(k);
    merged.push(d);
  }

  if (!validation.ok || requiredMappings.length > 0) {
    return { diagnostics: merged, requiredMappings };
  }

  return { adapter, diagnostics: merged, requiredMappings };
}
