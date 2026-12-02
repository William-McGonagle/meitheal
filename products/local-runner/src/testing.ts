/**
 * Convenience binder: real local-runner + `@meitheal/testkit` workspace lifecycle.
 * Kept in the runner package to avoid a testkit→runner dependency cycle.
 */
import {
  createTestWorkspace as createTestWorkspaceBase,
  type TestWorkspace,
  type TestWorkspaceOptions,
} from '@meitheal/testkit';
import { startRunner, type RunnerOptions } from './runtime/runner.js';

export type CreateLocalTestWorkspaceOptions = Omit<TestWorkspaceOptions, 'startRunner'>;

/** Init a temp workspace and start the real runner (`testMode: true` by default). */
export async function createLocalTestWorkspace(
  options: CreateLocalTestWorkspaceOptions = {},
): Promise<TestWorkspace> {
  return createTestWorkspaceBase({
    ...options,
    startRunner: (opts) => startRunner(opts as RunnerOptions),
  });
}

export type { TestWorkspace };
