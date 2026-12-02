import { PlatformError } from '@meitheal/contracts';

/** Thrown at authoring time when a define* DSL input is invalid. */
export class ManifestAuthoringError extends PlatformError {
  readonly path: string;

  constructor(message: string, path: string) {
    super('VALIDATION_FAILED', message, { details: { path } });
    this.name = 'ManifestAuthoringError';
    this.path = path;
  }
}

export interface ManifestDiagnostic {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly severity: 'error' | 'warning';
}

export function diagnostic(
  code: string,
  path: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): ManifestDiagnostic {
  return { code, path, message, severity };
}
