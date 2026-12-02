/**
 * Activation-time payload / input type-compatibility checks against event and
 * function JSON Schema contracts. Portable — no Node / runner imports.
 *
 * Static `object` / `lit` expression trees are validated when fully concrete.
 * Dynamic refs are accepted at authoring time; the durable host re-validates
 * evaluated payloads at step execution.
 */

import { satisfies, type JsonValue } from '@meitheal/contracts';
import type { Expr } from './expression.js';
import type { ValidationResult, WorkflowDiagnostic, WorkflowIR } from './types.js';

export interface WorkflowEventContract {
  readonly id: string;
  readonly version: string;
  readonly payloadSchema: { readonly [key: string]: JsonValue };
}

export interface WorkflowFunctionContract {
  readonly id: string;
  readonly version: string;
  readonly inputSchema: { readonly [key: string]: JsonValue };
}

export interface WorkflowContractCatalog {
  readonly events: readonly WorkflowEventContract[];
  readonly functions: readonly WorkflowFunctionContract[];
}

function diag(
  code: string,
  path: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): WorkflowDiagnostic {
  return { code, path, message, severity };
}

function resolveVersion(versions: readonly string[], range: string): string | undefined {
  const sorted = [...versions].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  for (const v of sorted) {
    if (satisfies(v, range)) return v;
  }
  return undefined;
}

function tryStaticValue(expr: Expr): { ok: true; value: JsonValue } | { ok: false } {
  switch (expr.op) {
    case 'lit':
      return { ok: true, value: expr.value as JsonValue };
    case 'object': {
      const out: Record<string, JsonValue> = {};
      for (const [k, child] of Object.entries(expr.fields)) {
        const r = tryStaticValue(child);
        if (!r.ok) return { ok: false };
        out[k] = r.value;
      }
      return { ok: true, value: out };
    }
    case 'array': {
      const out: JsonValue[] = [];
      for (const child of expr.items) {
        const r = tryStaticValue(child);
        if (!r.ok) return { ok: false };
        out.push(r.value);
      }
      return { ok: true, value: out };
    }
    default:
      return { ok: false };
  }
}

function matchesType(value: unknown, expected: string): boolean {
  if (expected === 'integer') {
    return typeof value === 'number' && Number.isInteger(value);
  }
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (expected === 'null') return value === null;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object') {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }
  return typeof value === expected;
}

function validateAgainstSchema(
  schema: { readonly [key: string]: JsonValue },
  value: unknown,
  path: string,
  errors: string[],
  depth = 0,
): void {
  if (depth > 16) {
    errors.push(`${path}: nesting too deep`);
    return;
  }
  if ('$ref' in schema || '$dynamicRef' in schema) {
    errors.push(`${path}: remote refs are not allowed`);
    return;
  }
  if (typeof schema['type'] === 'string' && !matchesType(value, schema['type'])) {
    errors.push(`${path}: expected type ${schema['type']}`);
    return;
  }
  if (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    schema['properties'] &&
    typeof schema['properties'] === 'object' &&
    !Array.isArray(schema['properties'])
  ) {
    const props = schema['properties'] as Record<string, { readonly [key: string]: JsonValue }>;
    const required = Array.isArray(schema['required'])
      ? schema['required'].filter((r): r is string => typeof r === 'string')
      : [];
    for (const key of required) {
      if (!(key in value)) errors.push(`${path}.${key}: required`);
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (props[key])
        validateAgainstSchema(props[key]!, child, `${path}.${key}`, errors, depth + 1);
      else if (schema['additionalProperties'] === false) {
        errors.push(`${path}.${key}: additional property not allowed`);
      }
    }
  }
}

/**
 * Validate workflow IR references against a contract catalog and check static
 * payload/input literals for JSON Schema compatibility.
 */
export function validateWorkflowTypeCompat(
  ir: WorkflowIR,
  catalog: WorkflowContractCatalog,
): ValidationResult {
  const diagnostics: WorkflowDiagnostic[] = [];
  const eventsById = new Map<string, WorkflowEventContract[]>();
  for (const ev of catalog.events) {
    const list = eventsById.get(ev.id) ?? [];
    list.push(ev);
    eventsById.set(ev.id, list);
  }
  const functionsById = new Map<string, WorkflowFunctionContract[]>();
  for (const fn of catalog.functions) {
    const list = functionsById.get(fn.id) ?? [];
    list.push(fn);
    functionsById.set(fn.id, list);
  }

  for (let i = 0; i < ir.triggers.length; i++) {
    const t = ir.triggers[i]!;
    if (t.kind !== 'event') continue;
    const versions = eventsById.get(t.eventContractId) ?? [];
    const resolved = resolveVersion(
      versions.map((v) => v.version),
      t.versionRange,
    );
    if (!resolved) {
      diagnostics.push(
        diag(
          'UNKNOWN_EVENT_CONTRACT',
          `triggers[${i}]`,
          `no event ${t.eventContractId} satisfies ${t.versionRange}`,
        ),
      );
    }
  }

  for (const step of ir.steps) {
    const path = `steps.${step.id}`;
    if (step.kind === 'invoke') {
      const versions = functionsById.get(step.functionId) ?? [];
      const resolved = resolveVersion(
        versions.map((v) => v.version),
        step.versionRange,
      );
      if (!resolved) {
        diagnostics.push(
          diag(
            'UNKNOWN_FUNCTION_CONTRACT',
            path,
            `no function ${step.functionId} satisfies ${step.versionRange}`,
          ),
        );
        continue;
      }
      const contract = versions.find((v) => v.version === resolved)!;
      const staticInput = tryStaticValue(step.input);
      if (staticInput.ok) {
        const errors: string[] = [];
        validateAgainstSchema(contract.inputSchema, staticInput.value, `${path}.input`, errors);
        for (const e of errors) {
          diagnostics.push(diag('INPUT_TYPE_MISMATCH', `${path}.input`, e));
        }
      }
    }
    if (step.kind === 'emit' || step.kind === 'waitForEvent') {
      const versions = eventsById.get(step.eventContractId) ?? [];
      const resolved = resolveVersion(
        versions.map((v) => v.version),
        step.versionRange,
      );
      if (!resolved) {
        diagnostics.push(
          diag(
            'UNKNOWN_EVENT_CONTRACT',
            path,
            `no event ${step.eventContractId} satisfies ${step.versionRange}`,
          ),
        );
        continue;
      }
      if (step.kind === 'emit') {
        const contract = versions.find((v) => v.version === resolved)!;
        const staticPayload = tryStaticValue(step.payload);
        if (staticPayload.ok) {
          const errors: string[] = [];
          validateAgainstSchema(
            contract.payloadSchema,
            staticPayload.value,
            `${path}.payload`,
            errors,
          );
          for (const e of errors) {
            diagnostics.push(diag('PAYLOAD_TYPE_MISMATCH', `${path}.payload`, e));
          }
        }
      }
    }
  }

  const errors = diagnostics.filter((d) => d.severity === 'error');
  return { ok: errors.length === 0, diagnostics };
}
