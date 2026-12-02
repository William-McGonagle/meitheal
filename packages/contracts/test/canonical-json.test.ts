import { describe, expect, it } from 'vitest';
import { PlatformError, canonicalize, digestJson, isJsonValue, sha256 } from '../src/index.js';

describe('canonical JSON', () => {
  it('sorts keys deterministically and strips whitespace', () => {
    expect(canonicalize({ b: 1, a: { d: [3, 2, { z: null, y: true }], c: 'x' } })).toBe(
      '{"a":{"c":"x","d":[3,2,{"y":true,"z":null}]},"b":1}',
    );
    expect(canonicalize({ a: 1, b: 2 })).toBe(canonicalize({ b: 2, a: 1 }));
  });

  it('sorts by UTF-16 code unit', () => {
    expect(canonicalize({ '\u{1F600}': 1, '\uFB01': 2 })).toBe('{"\u{1F600}":1,"\uFB01":2}');
  });

  it('rejects values without a canonical form', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    const bad: unknown[] = [
      undefined,
      () => 1,
      Symbol('x'),
      10n,
      NaN,
      Infinity,
      2 ** 60,
      new Date(),
      new Map(),
      cyclic,
      { a: undefined },
      '\uD800',
      { '\uDC00': 1 },
    ];
    for (const value of bad) {
      expect(() => canonicalize(value)).toThrow(PlatformError);
    }
  });

  it('bounds depth', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 100; i++) deep = [deep];
    expect(() => canonicalize(deep)).toThrow(PlatformError);
    expect(isJsonValue(deep)).toBe(false);
  });

  it('validates JSON values iteratively without stack overflow', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 200_000; i++) deep = { a: deep };
    expect(isJsonValue(deep)).toBe(false);
  });

  it('digests are stable and prefixed', async () => {
    expect(await sha256('abc')).toBe(
      'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(await digestJson({ b: 1, a: 2 })).toBe(await digestJson({ a: 2, b: 1 }));
    expect(await digestJson({ a: 1 })).not.toBe(await digestJson({ a: 2 }));
  });
});
