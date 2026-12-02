/**
 * Pure helpers for the Functions explorer (list formatting, persona rule, result display).
 */

export interface FunctionSchemaSummary {
  type: string | null;
  title: string | null;
  propertyKeys: readonly string[];
  required: readonly string[];
}

export interface FunctionCatalogItem {
  contractId: string;
  version: string;
  appId: string;
  appVersion: string;
  effects: readonly string[];
  idempotent: boolean;
  deadlineMs: number;
  maxDeadlineMs: number;
  declaredGrants: readonly {
    resource: string;
    operations: readonly string[];
    fields?: readonly string[] | null;
  }[];
  inputSchema: FunctionSchemaSummary;
  outputSchema: FunctionSchemaSummary;
}

export interface FunctionCatalogDetail extends FunctionCatalogItem {
  inputSchemaFull: Record<string, unknown>;
  outputSchemaFull: Record<string, unknown>;
  errors: readonly string[];
  requires: readonly { id: string; minProtocol?: string }[];
}

export interface FunctionLogEntry {
  at: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  correlationId?: string;
  invocationId?: string;
  contractId?: string;
  fields?: Record<string, unknown>;
}

/** Persona switching (`as`) is only offered when the runner reports testMode. */
export function canSelectPersona(testMode: boolean): boolean {
  return testMode === true;
}

export function formatSchemaSummary(summary: FunctionSchemaSummary): string {
  const type = summary.type ?? 'object';
  const keys = summary.propertyKeys;
  if (keys.length === 0) return type;
  const req = new Set(summary.required);
  const parts = keys.map((k) => (req.has(k) ? `${k}*` : k));
  return `${type} { ${parts.join(', ')} }`;
}

export function defaultInputJson(detail: FunctionCatalogDetail | undefined): string {
  if (!detail) return '{\n  \n}';
  const props = detail.inputSchema.propertyKeys;
  if (props.length === 0) return '{\n  \n}';
  const lines = props.map((k) => `  "${k}": null`);
  return `{\n${lines.join(',\n')}\n}`;
}

export function formatInvokeResult(result: {
  ok: boolean;
  output?: unknown;
  error?: { code?: string; message?: string; correlationId?: string };
  correlationId?: string;
}): string {
  if (result.ok) {
    return JSON.stringify(
      { output: result.output ?? null, correlationId: result.correlationId ?? null },
      null,
      2,
    );
  }
  return JSON.stringify(
    {
      error: {
        code: result.error?.code ?? 'INTERNAL',
        message: result.error?.message ?? 'Invocation failed',
        correlationId: result.error?.correlationId ?? result.correlationId ?? null,
      },
    },
    null,
    2,
  );
}

export function filterLogs(
  logs: readonly FunctionLogEntry[],
  opts: { contractId?: string; correlationId?: string },
): FunctionLogEntry[] {
  return logs.filter((l) => {
    if (opts.contractId !== undefined && l.contractId !== opts.contractId) return false;
    if (opts.correlationId !== undefined && l.correlationId !== opts.correlationId) return false;
    return true;
  });
}
