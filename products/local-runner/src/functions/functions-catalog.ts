/**
 * Shared summaries for function explorer APIs (shell + tests).
 */

import type { JsonValue } from '@meitheal/contracts';
import type { RegisteredFunction } from './functions-registry.js';

export interface JsonSchemaSummary {
  readonly type: string | null;
  readonly title: string | null;
  readonly propertyKeys: readonly string[];
  readonly required: readonly string[];
}

export interface FunctionCatalogItem {
  readonly contractId: string;
  readonly version: string;
  readonly appId: string;
  readonly appVersion: string;
  readonly effects: readonly string[];
  readonly idempotent: boolean;
  readonly deadlineMs: number;
  readonly maxDeadlineMs: number;
  readonly declaredGrants: readonly {
    readonly resource: string;
    readonly operations: readonly string[];
    readonly fields?: readonly string[] | null;
  }[];
  readonly inputSchema: JsonSchemaSummary;
  readonly outputSchema: JsonSchemaSummary;
}

export function summarizeJsonSchema(schema: {
  readonly [key: string]: JsonValue;
}): JsonSchemaSummary {
  const type = typeof schema['type'] === 'string' ? schema['type'] : null;
  const title = typeof schema['title'] === 'string' ? schema['title'] : null;
  const rawProps = schema['properties'];
  const propertyKeys =
    rawProps !== null && typeof rawProps === 'object' && !Array.isArray(rawProps)
      ? Object.keys(rawProps as Record<string, unknown>).sort()
      : [];
  const rawRequired = schema['required'];
  const required = Array.isArray(rawRequired)
    ? rawRequired
        .filter((x): x is string => typeof x === 'string')
        .slice()
        .sort()
    : [];
  return { type, title, propertyKeys, required };
}

export function toCatalogItem(fn: RegisteredFunction): FunctionCatalogItem {
  return {
    contractId: fn.contractId,
    version: fn.version,
    appId: fn.appId,
    appVersion: fn.appVersion,
    effects: [...fn.effects],
    idempotent: fn.retry.idempotent,
    deadlineMs: fn.deadline.defaultMs,
    maxDeadlineMs: fn.deadline.maxMs,
    declaredGrants: fn.permissionScope.declaredAccess.map((g) => {
      const base = {
        resource: g.resource,
        operations: [...g.operations],
      };
      if (g.fields === undefined) return base;
      return { ...base, fields: g.fields };
    }),
    inputSchema: summarizeJsonSchema(fn.inputSchema),
    outputSchema: summarizeJsonSchema(fn.outputSchema),
  };
}

export function toCatalogDetail(fn: RegisteredFunction): FunctionCatalogItem & {
  readonly inputSchemaFull: { readonly [key: string]: JsonValue };
  readonly outputSchemaFull: { readonly [key: string]: JsonValue };
  readonly errors: readonly string[];
  readonly requires: readonly { readonly id: string; readonly minProtocol?: string }[];
} {
  return {
    ...toCatalogItem(fn),
    inputSchemaFull: fn.inputSchema,
    outputSchemaFull: fn.outputSchema,
    errors: [...fn.errors],
    requires: fn.requires.map((r) =>
      r.minProtocol === undefined ? { id: r.id } : { id: r.id, minProtocol: r.minProtocol },
    ),
  };
}
