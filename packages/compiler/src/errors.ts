import { PlatformError, type ErrorCode } from '@meitheal/contracts';

/** Compiler diagnostic severity. */
export type DiagnosticSeverity = 'error' | 'warning' | 'info';

/**
 * Structured compiler diagnostic. Portability findings are checks, not security guarantees.
 */
export interface CompilerDiagnostic {
  readonly severity: DiagnosticSeverity;
  readonly code: string;
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly ruleId?: string;
  readonly importChain?: readonly string[];
}

export class CompilerError extends PlatformError {
  readonly diagnostics: readonly CompilerDiagnostic[];

  constructor(
    code: ErrorCode,
    message: string,
    options: {
      readonly diagnostics?: readonly CompilerDiagnostic[];
      readonly details?: Record<string, unknown>;
      readonly cause?: unknown;
    } = {},
  ) {
    super(code, message, {
      details: options.details,
      cause: options.cause,
    });
    this.name = 'CompilerError';
    this.diagnostics = options.diagnostics ?? [];
  }
}

export function diagnostic(
  severity: DiagnosticSeverity,
  code: string,
  message: string,
  extra: {
    readonly file?: string;
    readonly line?: number;
    readonly column?: number;
    readonly ruleId?: string;
    readonly importChain?: readonly string[];
  } = {},
): CompilerDiagnostic {
  return {
    severity,
    code,
    message,
    ...(extra.file !== undefined ? { file: extra.file } : {}),
    ...(extra.line !== undefined ? { line: extra.line } : {}),
    ...(extra.column !== undefined ? { column: extra.column } : {}),
    ...(extra.ruleId !== undefined ? { ruleId: extra.ruleId } : {}),
    ...(extra.importChain !== undefined ? { importChain: extra.importChain } : {}),
  };
}
