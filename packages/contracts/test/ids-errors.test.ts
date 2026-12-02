import { describe, expect, it } from 'vitest';
import {
  AppId,
  CorrelationId,
  DatabaseAlias,
  FunctionId,
  PlatformError,
  UserId,
  capabilityDiscoverySchema,
  fail,
  newId,
  pageRequestSchema,
  requireCapability,
  toWireError,
  unwrap,
  wireErrorSchema,
} from '../src/index.js';

describe('ids', () => {
  it('generates valid prefixed IDs', () => {
    expect(UserId.safeParse(newId('usr')).success).toBe(true);
    expect(CorrelationId.safeParse(newId('cor')).success).toBe(true);
    expect(UserId.safeParse(newId('cor')).success).toBe(false);
  });

  it('validates slugs and aliases', () => {
    expect(AppId.safeParse('customer-notes').success).toBe(true);
    expect(FunctionId.safeParse('customer-notes.create').success).toBe(true);
    for (const bad of ['Customer', '1abc', 'a..b', '../etc', 'a/b', '', '.a']) {
      expect(FunctionId.safeParse(bad).success, bad).toBe(false);
    }
    expect(DatabaseAlias.safeParse('crm').success).toBe(true);
    for (const bad of ['../crm', 'crm.sqlite', 'a b', '/tmp/x', 'CRM']) {
      expect(DatabaseAlias.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe('errors', () => {
  it('round-trips through the wire without losing structure', () => {
    const err = new PlatformError('CONFLICT', 'stale revision', {
      correlationId: 'cor_1',
      details: { expected: 3 },
    });
    const wire = wireErrorSchema.parse(err.toWire());
    const back = PlatformError.fromWire(wire);
    expect(back).toMatchObject({
      code: 'CONFLICT',
      retryable: false,
      correlationId: 'cor_1',
      details: { expected: 3 },
    });
  });

  it('never leaks internal error text', () => {
    const wire = toWireError(new Error('ENOENT /Users/secret/path'), 'cor_x');
    expect(wire).toEqual({
      code: 'INTERNAL',
      message: 'Internal error',
      retryable: false,
      correlationId: 'cor_x',
    });
  });

  it('unwrap throws structured errors', () => {
    expect(() => unwrap(fail(new PlatformError('NOT_FOUND', 'nope')))).toThrowError(/nope/);
  });
});

describe('capabilities', () => {
  const discovery = capabilityDiscoverySchema.parse({
    capabilities: [
      { id: 'storage', version: '1.0.0', status: 'available' },
      { id: 'email', version: '1.0.0', status: 'simulated', reason: 'test adapter' },
      { id: 'ai', version: '1.0.0', status: 'unavailable', reason: 'no local model' },
    ],
  });

  it('finds available capabilities by range', () => {
    expect(requireCapability(discovery, 'storage', '^1.0.0').id).toBe('storage');
  });

  it('fails with CAPABILITY_UNAVAILABLE instead of faking success', () => {
    for (const [id, range, opts] of [
      ['ai', '*', {}],
      ['missing', '*', {}],
      ['storage', '^2.0.0', {}],
      ['email', '*', {}],
    ] as const) {
      try {
        requireCapability(discovery, id, range, opts);
        expect.unreachable();
      } catch (e) {
        expect(e).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
      }
    }
    expect(requireCapability(discovery, 'email', '*', { allowSimulated: true }).status).toBe(
      'simulated',
    );
  });
});

describe('pagination', () => {
  it('bounds limits', () => {
    expect(pageRequestSchema.parse({}).limit).toBe(100);
    expect(pageRequestSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(pageRequestSchema.safeParse({ limit: 1001 }).success).toBe(false);
    expect(pageRequestSchema.safeParse({ limit: 1.5 }).success).toBe(false);
  });
});
