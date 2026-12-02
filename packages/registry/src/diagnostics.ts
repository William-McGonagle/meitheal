import type { JsonValue } from '@meitheal/contracts';
import type { RegistryDiagnostic, RegistryDiagnosticCode } from './types.js';
import { MAX_DIAGNOSTICS } from './limits.js';

export function diagnostic(
  code: RegistryDiagnosticCode,
  path: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
  details?: { readonly [key: string]: JsonValue },
): RegistryDiagnostic {
  const d: RegistryDiagnostic = { code, path, message, severity };
  if (details !== undefined) {
    return { ...d, details };
  }
  return d;
}

export function pushDiagnostic(list: RegistryDiagnostic[], entry: RegistryDiagnostic): void {
  if (list.length >= MAX_DIAGNOSTICS) return;
  list.push(entry);
}

export function hasErrors(diagnostics: readonly RegistryDiagnostic[]): boolean {
  return diagnostics.some((d) => d.severity === 'error');
}
