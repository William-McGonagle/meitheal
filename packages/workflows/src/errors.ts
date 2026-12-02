import { PlatformError } from '@meitheal/contracts';

/** Thrown at authoring / canonicalize time when the DSL input is invalid. */
export class WorkflowAuthoringError extends PlatformError {
  readonly path: string;

  constructor(message: string, path: string) {
    super('VALIDATION_FAILED', message, { details: { path } });
    this.name = 'WorkflowAuthoringError';
    this.path = path;
  }
}
