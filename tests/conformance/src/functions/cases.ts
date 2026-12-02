import type { FunctionConformanceCase } from './types.js';

export const functionConformanceCases: readonly FunctionConformanceCase[] = [
  {
    id: 'fn-echo-roundtrip',
    group: 'invoke',
    description: 'Echo function returns input',
    async run(adapter) {
      const input = { hello: 'world', n: 1 };
      const res = await adapter.invoke({
        actor: adapter.actors.owner,
        functionId: adapter.echoFunctionId,
        args: input,
      });
      if (!res.ok) throw new Error(`expected ok, got ${res.errorCode}`);
      if (JSON.stringify(res.output) !== JSON.stringify(input)) {
        throw new Error('echo output mismatch');
      }
    },
  },
  {
    id: 'fn-unknown-not-found',
    group: 'invoke',
    description: 'Unknown function → NOT_FOUND',
    async run(adapter) {
      const res = await adapter.invoke({
        actor: adapter.actors.owner,
        functionId: 'conformance.does-not-exist',
        args: {},
      });
      if (res.ok || res.errorCode !== 'NOT_FOUND') {
        throw new Error(`expected NOT_FOUND, got ${JSON.stringify(res)}`);
      }
    },
  },
  {
    id: 'fn-permission-denied',
    group: 'auth',
    description: 'Denied actor cannot invoke',
    async run(adapter) {
      const res = await adapter.invoke({
        actor: adapter.actors.denied,
        functionId: adapter.echoFunctionId,
        args: { x: 1 },
      });
      if (res.ok || res.errorCode !== 'PERMISSION_DENIED') {
        throw new Error(`expected PERMISSION_DENIED, got ${JSON.stringify(res)}`);
      }
    },
  },
];
