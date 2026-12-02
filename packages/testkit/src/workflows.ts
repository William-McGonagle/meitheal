import type { TestkitRunningRunner } from './runner-types.js';

/** Step the durable workflow interpreter once (timers/effects). */
export async function stepWorkflowsOnce(
  runner: TestkitRunningRunner,
): Promise<{ timers: number; advanced: number }> {
  return runner.workflows.tickOnce();
}

export async function advanceWorkflows(
  runner: TestkitRunningRunner,
  clock: { advance(ms: number): Date },
  ms: number,
): Promise<{ timers: number; advanced: number; now: Date }> {
  const now = clock.advance(ms);
  const tick = await runner.workflows.tickOnce();
  return { ...tick, now };
}
