import type { JsonValue } from '@meitheal/contracts';

export type FunctionConformanceActor = { readonly id: string };

export interface FunctionAdapterUnderTest {
  readonly name: string;
  readonly actors: {
    readonly owner: FunctionConformanceActor;
    readonly denied: FunctionConformanceActor;
  };
  /** Echo-capable function id installed for the suite. */
  readonly echoFunctionId: string;
  invoke(input: {
    actor: FunctionConformanceActor;
    functionId: string;
    version?: string;
    args: JsonValue;
  }): Promise<{ ok: true; output: JsonValue } | { ok: false; errorCode: string }>;
}

export type FunctionConformanceCase = {
  readonly id: string;
  readonly group: string;
  readonly description: string;
  readonly run: (adapter: FunctionAdapterUnderTest) => Promise<void>;
};
