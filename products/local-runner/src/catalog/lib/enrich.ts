import type {
  CatalogEventEntry,
  CatalogFunctionEntry,
  CatalogSchemaEntry,
  CatalogSideEffect,
  CatalogUiSlotEntry,
} from './types.js';

function exampleFromJsonSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return {};
  const s = schema as Record<string, unknown>;
  if (s['type'] === 'object' && s['properties'] && typeof s['properties'] === 'object') {
    const props = s['properties'] as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, prop] of Object.entries(props)) {
      if (!prop || typeof prop !== 'object') {
        out[key] = null;
        continue;
      }
      const p = prop as Record<string, unknown>;
      if (p['default'] !== undefined) out[key] = p['default'];
      else if (p['examples'] && Array.isArray(p['examples']) && p['examples'].length > 0)
        out[key] = p['examples'][0];
      else if (p['enum'] && Array.isArray(p['enum']) && p['enum'].length > 0)
        out[key] = p['enum'][0];
      else if (p['type'] === 'string') out[key] = '';
      else if (p['type'] === 'number' || p['type'] === 'integer') out[key] = 0;
      else if (p['type'] === 'boolean') out[key] = false;
      else if (p['type'] === 'array') out[key] = [];
      else if (p['type'] === 'object') out[key] = {};
      else out[key] = null;
    }
    return out;
  }
  return {};
}

function inferFunctionSideEffects(fn: CatalogFunctionEntry): CatalogSideEffect[] {
  const id = fn.id.toLowerCase();
  const effects = new Set<CatalogSideEffect>();
  if (/(create|write|update|delete|set|put|patch|remove)/.test(id)) effects.add('write');
  if (/(list|get|find|read|show|search)/.test(id)) effects.add('read');
  if (/(emit|publish)/.test(id)) effects.add('emit');
  if (/(call|invoke|run)/.test(id)) effects.add('invoke');
  if (effects.size === 0) effects.add('unknown');
  return [...effects];
}

/**
 * Enrich catalog entries with semantics, side-effect hints, example calls and slot context.
 * Operates only on already-authorized public IR — never reads private source.
 */
export function enrichFunctionEntry(fn: CatalogFunctionEntry): CatalogFunctionEntry {
  const sideEffects = fn.sideEffects ?? inferFunctionSideEffects(fn);
  const exampleCall =
    fn.exampleCall ??
    (fn.inputSchema
      ? {
          input: exampleFromJsonSchema(fn.inputSchema),
          notes:
            'Synthesized from public inputSchema; validate against the live contract before calling.',
        }
      : undefined);
  const semantics =
    fn.semantics ??
    `Function \`${fn.id}@${fn.version}\`${fn.appId ? ` from app \`${fn.appId}\`` : ''}. ` +
      `Side effects (inferred/declared): ${sideEffects.join(', ')}. ` +
      'Invoke only through the SDK/gateway; identity is derived at the trusted boundary.';
  return {
    ...fn,
    sideEffects,
    ...(exampleCall !== undefined ? { exampleCall } : {}),
    semantics,
  };
}

export function enrichSchemaEntry(schema: CatalogSchemaEntry): CatalogSchemaEntry {
  if (schema.semantics) return schema;
  return {
    ...schema,
    semantics: `Schema \`${schema.id}@${schema.version}\` (digest ${schema.digest ?? 'unknown'}). Use via ctx.db / generated factories; never open SQLite from app code.`,
  };
}

export function enrichEventEntry(event: CatalogEventEntry): CatalogEventEntry {
  const sideEffects = event.sideEffects ?? (['emit'] as CatalogSideEffect[]);
  return {
    ...event,
    sideEffects,
    semantics:
      event.semantics ??
      `Event \`${event.id}@${event.version}\`${event.appId ? ` from \`${event.appId}\`` : ''}. At-least-once delivery; handlers must be idempotent.`,
    ...(event.examplePayload === undefined ? { examplePayload: {} } : {}),
  };
}

export function enrichUiSlotEntry(slot: CatalogUiSlotEntry): CatalogUiSlotEntry {
  const extensionId = slot.extensionId;
  const parts = extensionId.split('/');
  const interfaceId = slot.interfaceId ?? parts[0];
  const slotId = slot.slotId ?? parts[1] ?? extensionId;
  return {
    ...slot,
    interfaceId,
    slotId,
    slotContext:
      slot.slotContext ??
      ({
        extensionId,
        interfaceId,
        slotId,
        notes:
          'Host supplies typed slot context; contributions must match the published interface contract.',
      } as Record<string, unknown>),
    semantics:
      slot.semantics ??
      `UI contribution \`${extensionId}\`${slot.appId ? ` from \`${slot.appId}\`` : ''}. Mount only through the UI gateway; slot compatibility is checked at install.`,
  };
}

export function enrichCatalogEntries(input: {
  schemas: CatalogSchemaEntry[];
  functions: CatalogFunctionEntry[];
  uiSlots: CatalogUiSlotEntry[];
  events: CatalogEventEntry[];
}): {
  schemas: CatalogSchemaEntry[];
  functions: CatalogFunctionEntry[];
  uiSlots: CatalogUiSlotEntry[];
  events: CatalogEventEntry[];
} {
  return {
    schemas: input.schemas.map(enrichSchemaEntry),
    functions: input.functions.map(enrichFunctionEntry),
    uiSlots: input.uiSlots.map(enrichUiSlotEntry),
    events: input.events.map(enrichEventEntry),
  };
}
