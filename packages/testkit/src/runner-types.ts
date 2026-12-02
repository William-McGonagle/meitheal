import type { CallerScope, JsonValue } from '@meitheal/contracts';
import type { Workspace } from '@meitheal/adapter-local';

/**
 * Structural runner surface used by testkit helpers.
 * Avoids a package dependency cycle on `@meitheal/local-runner`.
 */
export interface TestkitFunctionInvoker {
  invokeFunction(input: {
    caller: CallerScope;
    contractId: string;
    version?: string;
    input: JsonValue;
    idempotencyKey?: string;
  }): Promise<JsonValue>;
}

export interface TestkitEventsService {
  tickOnce(): Promise<{ deliveries: number; jobs: number; schedules: number }>;
  replayDeadLetter(deadLetterId: string): { eventId: string; deliveryIds: string[] };
}

export interface TestkitWorkflowsService {
  tickOnce(): Promise<{ timers: number; advanced: number }>;
}

export interface TestkitRunningRunner {
  readonly url: string;
  readonly port: number;
  readonly workspace: Workspace;
  stop(reason?: string): Promise<void>;
  readonly functions: TestkitFunctionInvoker;
  readonly events: TestkitEventsService;
  readonly workflows: TestkitWorkflowsService;
}

export interface TestkitEventsTestHooks {
  readonly clock?: { now(): Date };
  readonly autoStart?: boolean;
  readonly leaseMs?: number;
  readonly pollIntervalMs?: number;
}

export interface TestkitWorkflowsTestHooks {
  readonly clock?: { now(): Date };
  readonly autoDrive?: boolean;
}

export interface TestkitStartRunnerOptions {
  root: string;
  testMode?: boolean;
  handleSignals?: boolean;
  shellDir?: string | null;
  eventsTestHooks?: TestkitEventsTestHooks;
  workflowsTestHooks?: TestkitWorkflowsTestHooks;
}

export type TestkitStartRunner = (
  options: TestkitStartRunnerOptions,
) => Promise<TestkitRunningRunner>;
