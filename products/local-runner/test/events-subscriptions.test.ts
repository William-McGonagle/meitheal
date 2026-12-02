import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openControlDb, createAppRegistry } from '@meitheal/adapter-sqlite';
import {
  createEventContractsRegistry,
  subscriptionHandlerId,
} from '../src/events/events-contracts.js';
import { createSubscriptionsResolver } from '../src/events/events-subscriptions.js';
import { computeBackoffMs, SequenceRandomFixture } from '../src/events/events-backoff.js';
import { createControllableClockFixture } from '../src/events/events-service.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('subscriptionHandlerId', () => {
  it('prefixes on.', () => {
    expect(subscriptionHandlerId('invoice.paid')).toBe('on.invoice.paid');
  });
});

describe('empty registries', () => {
  it('contracts/subscriptions empty without active release', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sub-'));
    dirs.push(dir);
    const { db } = openControlDb(join(dir, 'c.sqlite'));
    const registry = createAppRegistry(db);
    const contracts = createEventContractsRegistry({ registry });
    const subs = createSubscriptionsResolver({
      registry,
      resolveInstallationId: () => undefined,
    });
    expect(contracts.list()).toEqual([]);
    expect(subs.list()).toEqual([]);
    db.close();
  });
});

describe('controllable clock fixture', () => {
  it('advances and sets forward only', () => {
    const clock = createControllableClockFixture(new Date(1000));
    expect(clock.now().getTime()).toBe(1000);
    clock.advance(500);
    expect(clock.now().getTime()).toBe(1500);
    clock.set(new Date(2000));
    expect(clock.now().getTime()).toBe(2000);
  });
});

describe('backoff matrix', () => {
  const random = new SequenceRandomFixture([0, 0.25, 0.5, 0.75]);
  for (const attempt of [1, 2, 3, 4, 5, 8]) {
    it(`attempt ${attempt} stays within max`, () => {
      const v = computeBackoffMs({
        attempt,
        baseMs: 100,
        maxMs: 10_000,
        jitterRatio: 0.2,
        random,
      });
      expect(v).toBeGreaterThanOrEqual(100);
      expect(v).toBeLessThanOrEqual(10_000);
    });
  }
});
