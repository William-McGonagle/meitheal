/**
 * Load portable fixture manifests (Phase 15.06).
 * Hosted adapters can consume the same JSON; local pass ≠ hosted parity.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type ConformanceSuiteName = 'data' | 'functions' | 'events' | 'ui' | 'registry';

export interface ConformanceFixtureManifest {
  readonly kind: 'platform.conformance-fixture';
  readonly formatVersion: 1;
  readonly suite: ConformanceSuiteName;
  readonly description?: string;
  readonly hostedParity: string;
  readonly hostedParityNote?: string;
  readonly cases: ReadonlyArray<{
    readonly id: string;
    readonly group: string;
    readonly expect: unknown;
  }>;
}

const fixturesRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

export function loadConformanceFixture(suite: ConformanceSuiteName): ConformanceFixtureManifest {
  const raw = JSON.parse(
    readFileSync(join(fixturesRoot, suite, 'manifest.json'), 'utf8'),
  ) as ConformanceFixtureManifest;
  if (raw.kind !== 'platform.conformance-fixture' || raw.formatVersion !== 1) {
    throw new Error(`Invalid conformance fixture for suite ${suite}`);
  }
  return raw;
}

export function listConformanceSuites(): ConformanceSuiteName[] {
  return ['data', 'functions', 'events', 'ui', 'registry'];
}
