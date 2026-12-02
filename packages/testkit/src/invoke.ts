import type { CallerScope, JsonValue } from '@meitheal/contracts';
import { testkitHttpCall } from './http.js';
import { sessionHeaders, type TestSession } from './personas.js';
import type { TestkitRunningRunner } from './runner-types.js';

/**
 * Invoke a function through the in-process FunctionInvoker (trusted test embedder path).
 * Identity must still come from a real CallerScope — never from app payloads.
 */
export async function invokeFunctionFixture(
  runner: TestkitRunningRunner,
  input: {
    caller: CallerScope;
    contractId: string;
    version?: string;
    input: JsonValue;
    idempotencyKey?: string;
  },
): Promise<JsonValue> {
  return runner.functions.invokeFunction({
    caller: input.caller,
    contractId: input.contractId,
    ...(input.version !== undefined ? { version: input.version } : {}),
    input: input.input,
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
  });
}

/** Admin HTTP function call (CLI-equivalent path). */
export async function adminCallFunction(
  port: number,
  adminKey: string,
  input: { functionId: string; version?: string; args: JsonValue; as?: string },
): Promise<{ status: number; body: unknown }> {
  const res = await testkitHttpCall(port, 'POST', '/_admin/functions/call', {
    headers: { authorization: `Bearer ${adminKey}` },
    body: {
      functionId: input.functionId,
      ...(input.version !== undefined ? { version: input.version } : {}),
      input: input.args,
      ...(input.as !== undefined ? { as: input.as } : {}),
    },
  });
  return { status: res.status, body: res.body };
}

/** Session-authenticated shell/API function invoke when exposed. */
export async function sessionCallFunction(
  port: number,
  session: TestSession,
  input: { functionId: string; version?: string; args: JsonValue },
): Promise<{ status: number; body: unknown }> {
  const res = await testkitHttpCall(port, 'POST', '/api/functions/call', {
    headers: sessionHeaders(session),
    body: {
      functionId: input.functionId,
      ...(input.version !== undefined ? { version: input.version } : {}),
      input: input.args,
    },
  });
  return { status: res.status, body: res.body };
}
