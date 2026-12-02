import { describe, expect, it } from 'vitest';
import { listConformanceSuites, loadConformanceFixture } from '../src/fixtures.js';

describe('conformance fixture manifests (15.06)', () => {
  it('loads portable manifests for every suite', () => {
    for (const suite of listConformanceSuites()) {
      const m = loadConformanceFixture(suite);
      expect(m.kind).toBe('platform.conformance-fixture');
      expect(m.formatVersion).toBe(1);
      expect(m.suite).toBe(suite);
      expect(m.hostedParity).toBe('not-applicable');
      expect(m.cases.length).toBeGreaterThan(0);
    }
  });
});
