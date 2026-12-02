import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  adminKeyPath,
  initWorkspace,
  workspacePaths,
  type Workspace,
} from '@meitheal/adapter-local';
import { createControllableClockFixture, type ControllableClockFixture } from './clock.js';
import type {
  TestkitEventsTestHooks,
  TestkitRunningRunner,
  TestkitStartRunner,
  TestkitStartRunnerOptions,
  TestkitWorkflowsTestHooks,
} from './runner-types.js';

export interface TestWorkspaceOptions {
  /** Required: bind the real local-runner `startRunner` (keeps testkit free of a runner package cycle). */
  readonly startRunner: TestkitStartRunner;
  readonly prefix?: string;
  readonly name?: string;
  /** Extra startRunner options (testMode defaults to true). */
  readonly runner?: Omit<TestkitStartRunnerOptions, 'root' | 'testMode'> & { testMode?: boolean };
  /** When true (default), inject a shared controllable clock into events + workflows hooks. */
  readonly deterministicClock?: boolean;
  readonly clockStart?: Date;
}

export interface TestWorkspace {
  readonly root: string;
  readonly workspace: Workspace;
  readonly runner: TestkitRunningRunner;
  readonly adminKey: string;
  readonly port: number;
  readonly url: string;
  readonly clock: ControllableClockFixture | undefined;
  /** Stop runner and delete the temp workspace directory. */
  dispose(): Promise<void>;
  /** Stop runner but keep files (for crash/restart tests). */
  stopRunner(): Promise<void>;
}

/**
 * Real SQLite workspace lifecycle for integration tests.
 * Uses adapter-local init + caller-provided startRunner — never an in-memory production substitute.
 */
export async function createTestWorkspace(options: TestWorkspaceOptions): Promise<TestWorkspace> {
  const root = mkdtempSync(join(tmpdir(), options.prefix ?? 'platform-testkit-'));
  const { workspace } = initWorkspace(root, { name: options.name ?? 'testkit' });
  const clock =
    options.deterministicClock === false
      ? undefined
      : createControllableClockFixture(options.clockStart ?? new Date(0));

  let eventsHooks: TestkitEventsTestHooks | undefined = options.runner?.eventsTestHooks;
  let workflowsHooks: TestkitWorkflowsTestHooks | undefined = options.runner?.workflowsTestHooks;
  if (clock) {
    eventsHooks = { autoStart: false, ...eventsHooks, clock };
    workflowsHooks = { ...workflowsHooks, clock };
  }

  const startOpts: TestkitStartRunnerOptions = {
    root,
    testMode: options.runner?.testMode ?? true,
    handleSignals: false,
    shellDir: options.runner?.shellDir ?? null,
  };
  if (options.runner?.handleSignals !== undefined) {
    startOpts.handleSignals = options.runner.handleSignals;
  }
  if (eventsHooks !== undefined) startOpts.eventsTestHooks = eventsHooks;
  if (workflowsHooks !== undefined) startOpts.workflowsTestHooks = workflowsHooks;

  const runner = await options.startRunner(startOpts);

  const paths = workspacePaths(root);
  const adminKey = readFileSync(adminKeyPath(paths), 'utf8').trim();

  let disposed = false;
  return {
    root,
    workspace,
    runner,
    adminKey,
    port: runner.port,
    url: runner.url,
    clock,
    async stopRunner() {
      await runner.stop('testkit-stop');
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        await runner.stop('testkit-dispose');
      } catch {
        /* already stopped */
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}
