import { describe, expect, it } from 'vitest';
import { loadConformanceFixture } from '../fixtures.js';
import { functionConformanceCases } from './cases.js';
import type { FunctionAdapterUnderTest } from './types.js';

export interface FunctionConformanceOptions {
  readonly name: string;
  readonly create: () => Promise<FunctionAdapterUnderTest> | FunctionAdapterUnderTest;
}

/**
 * Portable function conformance harness. Publish for future hosted adapters.
 * Local pass is not hosted parity (ADR-0004).
 */
export function runFunctionConformance(options: FunctionConformanceOptions): void {
  const manifest = loadConformanceFixture('functions');
  describe(`function conformance: ${options.name}`, () => {
    it('fixture manifest lists hostedParity as not-applicable until a host exists', () => {
      expect(manifest.hostedParity).toBe('not-applicable');
      expect(manifest.cases.length).toBeGreaterThan(0);
    });

    for (const c of functionConformanceCases) {
      it(`${c.id}: ${c.description}`, async () => {
        const adapter = await options.create();
        await c.run(adapter);
      });
    }
  });
}

export { functionConformanceCases };
export type { FunctionAdapterUnderTest, FunctionConformanceCase } from './types.js';
