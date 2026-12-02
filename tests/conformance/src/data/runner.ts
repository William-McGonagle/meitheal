import { describe, expect, it } from 'vitest';
import { dataConformanceCases } from './cases.js';
import type { DataAdapterUnderTest, DataConformanceCase } from './types.js';

export type DataConformanceOptions = {
  readonly name: string;
  readonly create: () => Promise<DataAdapterUnderTest> | DataAdapterUnderTest;
  /** Optional case-id allow-list. */
  readonly only?: readonly string[];
  /** Optional case-id deny-list. */
  readonly skip?: readonly string[];
  /** Optional group allow-list (encoding|filters|…). */
  readonly groups?: readonly string[];
};

/**
 * Run the portable data conformance suite against an adapter-under-test.
 * A local pass is NOT proof of hosted dialect parity.
 */
export function runDataConformance(options: DataConformanceOptions): void {
  const all = dataConformanceCases();
  const selected = all.filter((c) => {
    if (options.only && !options.only.includes(c.id)) return false;
    if (options.skip && options.skip.includes(c.id)) return false;
    if (options.groups && !options.groups.includes(c.group)) return false;
    return true;
  });

  describe(`data conformance: ${options.name}`, () => {
    it('exposes at least one selected case', () => {
      expect(selected.length).toBeGreaterThan(0);
    });

    const byGroup = new Map<string, DataConformanceCase[]>();
    for (const c of selected) {
      const list = byGroup.get(c.group) ?? [];
      list.push(c);
      byGroup.set(c.group, list);
    }

    for (const [group, cases] of byGroup) {
      describe(group, () => {
        for (const c of cases) {
          it(`${c.id}: ${c.description}`, async () => {
            const adapter = await options.create();
            await c.run(adapter);
          });
        }
      });
    }
  });
}

export { dataConformanceCases };
export type { DataAdapterUnderTest, DataConformanceCase };
