import { PlatformError } from '@meitheal/contracts';
import type { WireLiteral } from '@meitheal/query';
import type { AdapterIR, AdapterFieldEntry, FieldMapping } from './types.js';
import {
  fromWireLiteral,
  scalarKey,
  scalarsEqual,
  toWireLiteral,
  type AdapterScalar,
} from './wire-value.js';

function asScalar(lit: WireLiteral): AdapterScalar {
  return fromWireLiteral(lit);
}

function asWire(v: AdapterScalar): WireLiteral {
  return toWireLiteral(v) as WireLiteral;
}

function findTable(adapter: AdapterIR, consumerTableId: string) {
  return adapter.tables.find((t) => t.consumerTableId === consumerTableId);
}

function findField(
  adapter: AdapterIR,
  consumerTableId: string,
  consumerFieldId: string,
): AdapterFieldEntry | undefined {
  const table = findTable(adapter, consumerTableId);
  return table?.fields.find((f) => f.consumerFieldId === consumerFieldId);
}

function readMap(
  mapping: Extract<FieldMapping, { kind: 'map' }>,
  physical: AdapterScalar,
): AdapterScalar {
  for (const c of mapping.cases) {
    if (scalarsEqual(c.from, physical)) return c.to;
  }
  if (mapping.default !== undefined) return mapping.default;
  throw new PlatformError(
    'VALIDATION_FAILED',
    `map has no case for physical value ${scalarKey(physical)} and no default`,
  );
}

function writeMap(
  mapping: Extract<FieldMapping, { kind: 'map' }>,
  consumer: AdapterScalar,
): AdapterScalar {
  const matches = mapping.cases.filter((c) => scalarsEqual(c.to, consumer));
  if (matches.length === 1) return matches[0]!.from;
  if (matches.length === 0) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `map has no write target for consumer value ${scalarKey(consumer)}`,
    );
  }
  throw new PlatformError(
    'VALIDATION_FAILED',
    `map write is ambiguous for consumer value ${scalarKey(consumer)} (${matches.length} physical targets)`,
  );
}

function castRead(
  mapping: Extract<FieldMapping, { kind: 'cast' }>,
  physical: AdapterScalar,
): AdapterScalar {
  // physical has type `to`, consumer expects `from`
  if (physical.type === 'null') return { type: 'null' };

  if (mapping.from === 'integer' && mapping.to === 'bigint') {
    if (physical.type !== 'bigint') {
      throw new PlatformError('VALIDATION_FAILED', `expected bigint, got ${physical.type}`);
    }
    const n = Number(physical.value);
    if (!Number.isSafeInteger(n)) {
      throw new PlatformError(
        'VALIDATION_FAILED',
        `bigint ${physical.value} does not fit consumer integer`,
      );
    }
    return { type: 'integer', value: n };
  }

  if (mapping.from === 'integer' && mapping.to.startsWith('decimal(')) {
    if (physical.type !== 'decimal') {
      throw new PlatformError('VALIDATION_FAILED', `expected decimal, got ${physical.type}`);
    }
    if (!/^-?\d+$/.test(physical.value.split('.')[0] ?? '') || physical.value.includes('.')) {
      // Allow .0*
      const [whole, frac] = physical.value.split('.');
      if (frac !== undefined && /[1-9]/.test(frac)) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          `decimal ${physical.value} does not fit consumer integer`,
        );
      }
      const n = Number(whole);
      if (!Number.isSafeInteger(n)) {
        throw new PlatformError('VALIDATION_FAILED', `decimal out of integer range`);
      }
      return { type: 'integer', value: n };
    }
    const n = Number(physical.value);
    if (!Number.isSafeInteger(n)) {
      throw new PlatformError('VALIDATION_FAILED', `decimal out of integer range`);
    }
    return { type: 'integer', value: n };
  }

  if (mapping.from === 'uuid' && mapping.to === 'text') {
    if (physical.type !== 'text') {
      throw new PlatformError('VALIDATION_FAILED', `expected text, got ${physical.type}`);
    }
    return { type: 'uuid', value: physical.value };
  }

  if (mapping.from === 'enum' && mapping.to === 'text') {
    if (physical.type !== 'text') {
      throw new PlatformError('VALIDATION_FAILED', `expected text, got ${physical.type}`);
    }
    return { type: 'text', value: physical.value };
  }

  if (mapping.from === 'date' && mapping.to === 'timestamp') {
    if (physical.type !== 'timestamp') {
      throw new PlatformError('VALIDATION_FAILED', `expected timestamp, got ${physical.type}`);
    }
    // Extract date portion
    const date = physical.value.slice(0, 10);
    return { type: 'text', value: date };
  }

  if (mapping.from.startsWith('decimal(') && mapping.to.startsWith('decimal(')) {
    if (physical.type !== 'decimal') {
      throw new PlatformError('VALIDATION_FAILED', `expected decimal, got ${physical.type}`);
    }
    return physical;
  }

  if (mapping.from === 'text' && mapping.to === 'text') {
    return physical;
  }

  throw new PlatformError(
    'CAPABILITY_UNAVAILABLE',
    `unsupported cast read ${mapping.from}←${mapping.to}`,
  );
}

function castWrite(
  mapping: Extract<FieldMapping, { kind: 'cast' }>,
  consumer: AdapterScalar,
): AdapterScalar {
  if (consumer.type === 'null') return { type: 'null' };

  if (mapping.from === 'integer' && mapping.to === 'bigint') {
    if (consumer.type !== 'integer') {
      throw new PlatformError('VALIDATION_FAILED', `expected integer, got ${consumer.type}`);
    }
    return { type: 'bigint', value: String(consumer.value) };
  }

  if (mapping.from === 'integer' && mapping.to.startsWith('decimal(')) {
    if (consumer.type !== 'integer') {
      throw new PlatformError('VALIDATION_FAILED', `expected integer, got ${consumer.type}`);
    }
    return { type: 'decimal', value: String(consumer.value) };
  }

  if (mapping.from === 'uuid' && mapping.to === 'text') {
    if (consumer.type !== 'uuid') {
      throw new PlatformError('VALIDATION_FAILED', `expected uuid, got ${consumer.type}`);
    }
    return { type: 'text', value: consumer.value };
  }

  if (mapping.from === 'enum' && mapping.to === 'text') {
    // enum wire is text-tagged in query layer
    if (consumer.type !== 'text') {
      throw new PlatformError(
        'VALIDATION_FAILED',
        `expected text enum value, got ${consumer.type}`,
      );
    }
    return { type: 'text', value: consumer.value };
  }

  if (mapping.from === 'date' && mapping.to === 'timestamp') {
    const raw = consumer.type === 'text' ? consumer.value : null;
    if (raw === null || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      throw new PlatformError('VALIDATION_FAILED', `expected date YYYY-MM-DD`);
    }
    return { type: 'timestamp', value: `${raw}T00:00:00.000Z` };
  }

  if (mapping.from.startsWith('decimal(') && mapping.to.startsWith('decimal(')) {
    if (consumer.type !== 'decimal') {
      throw new PlatformError('VALIDATION_FAILED', `expected decimal, got ${consumer.type}`);
    }
    return consumer;
  }

  if (mapping.from === 'text' && mapping.to === 'text') {
    return consumer;
  }

  throw new PlatformError(
    'CAPABILITY_UNAVAILABLE',
    `unsupported cast write ${mapping.from}→${mapping.to}`,
  );
}

function projectValue(
  mapping: FieldMapping,
  physicalRow: Record<string, WireLiteral>,
): WireLiteral {
  switch (mapping.kind) {
    case 'field': {
      const v = physicalRow[mapping.physicalFieldId];
      if (v === undefined) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          `physical row missing field "${mapping.physicalFieldId}"`,
        );
      }
      return v;
    }
    case 'cast': {
      const v = physicalRow[mapping.physicalFieldId];
      if (v === undefined) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          `physical row missing field "${mapping.physicalFieldId}"`,
        );
      }
      return asWire(castRead(mapping, asScalar(v)));
    }
    case 'constant':
      return asWire(mapping.value);
    case 'map': {
      const v = physicalRow[mapping.physicalFieldId];
      if (v === undefined) {
        throw new PlatformError(
          'VALIDATION_FAILED',
          `physical row missing field "${mapping.physicalFieldId}"`,
        );
      }
      return asWire(readMap(mapping, asScalar(v)));
    }
    case 'default': {
      const v = physicalRow[mapping.physicalFieldId];
      if (v === undefined || v.type === 'null') return asWire(mapping.value);
      return v;
    }
    case 'coalesce': {
      for (const id of mapping.physicalFieldIds) {
        const v = physicalRow[id];
        if (v !== undefined && v.type !== 'null') return v;
      }
      return { type: 'null' };
    }
  }
}

function writeValue(
  mapping: FieldMapping,
  consumerValue: WireLiteral,
): { fieldId: string; value: WireLiteral } | null {
  switch (mapping.kind) {
    case 'field':
      return { fieldId: mapping.physicalFieldId, value: consumerValue };
    case 'cast':
      return {
        fieldId: mapping.physicalFieldId,
        value: asWire(castWrite(mapping, asScalar(consumerValue))),
      };
    case 'constant':
      throw new PlatformError('CAPABILITY_UNAVAILABLE', 'constant mapping is not writable');
    case 'map':
      return {
        fieldId: mapping.physicalFieldId,
        value: asWire(writeMap(mapping, asScalar(consumerValue))),
      };
    case 'default':
      return { fieldId: mapping.physicalFieldId, value: consumerValue };
    case 'coalesce':
      throw new PlatformError('CAPABILITY_UNAVAILABLE', 'coalesce mapping is not writable');
  }
}

/**
 * Map a physical result row (wire values keyed by physical field id) into the
 * consumer shape. Unknown physical fields are dropped.
 */
export function translateRowOut(
  adapter: AdapterIR,
  consumerTableId: string,
  physicalRow: Record<string, WireLiteral>,
): Record<string, WireLiteral> {
  // Reject prototype pollution keys in input
  if (Object.prototype.hasOwnProperty.call(physicalRow, '__proto__')) {
    throw new PlatformError('VALIDATION_FAILED', 'hostile key "__proto__" in physical row');
  }

  const table = findTable(adapter, consumerTableId);
  if (!table) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `no adapter table for consumer "${consumerTableId}"`,
    );
  }

  const out: Record<string, WireLiteral> = Object.create(null) as Record<string, WireLiteral>;
  for (const entry of table.fields) {
    if (!entry.capabilities.readable) {
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        `field "${entry.consumerFieldId}" is not readable through this adapter`,
      );
    }
    out[entry.consumerFieldId] = projectValue(entry.mapping, physicalRow);
  }
  return out;
}

/**
 * Translate a consumer write patch into physical field values.
 * Only fields present in `consumerData` are emitted — unknown newer physical
 * fields are intentionally omitted so UPDATE leaves them untouched.
 */
export function translatePatchIn(
  adapter: AdapterIR,
  consumerTableId: string,
  consumerData: Record<string, WireLiteral>,
): Record<string, WireLiteral> {
  if (Object.prototype.hasOwnProperty.call(consumerData, '__proto__')) {
    throw new PlatformError('VALIDATION_FAILED', 'hostile key "__proto__" in consumer data');
  }
  // Also reject constructor / prototype pollution via Object.keys only
  for (const key of Object.keys(consumerData)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new PlatformError('VALIDATION_FAILED', `hostile key "${key}" in consumer data`);
    }
  }

  const table = findTable(adapter, consumerTableId);
  if (!table) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `no adapter table for consumer "${consumerTableId}"`,
    );
  }

  const out: Record<string, WireLiteral> = Object.create(null) as Record<string, WireLiteral>;
  for (const key of Object.keys(consumerData)) {
    const entry = table.fields.find((f) => f.consumerFieldId === key);
    if (!entry) {
      throw new PlatformError('VALIDATION_FAILED', `unknown consumer field "${key}" in write data`);
    }
    if (!entry.capabilities.writable) {
      throw new PlatformError(
        'CAPABILITY_UNAVAILABLE',
        `field "${key}" is not writable through this adapter`,
      );
    }
    const translated = writeValue(entry.mapping, consumerData[key]!);
    if (translated) {
      out[translated.fieldId] = translated.value;
    }
  }
  return out;
}

export {
  findTable,
  findField,
  asScalar,
  asWire,
  readMap,
  writeMap,
  castRead,
  castWrite,
  projectValue,
};
