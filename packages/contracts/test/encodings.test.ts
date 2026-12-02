import { describe, expect, it } from 'vitest';
import {
  PlatformError,
  decodeBigint,
  decodeTimestamp,
  encodeBigint,
  encodeTimestamp,
  normalizeDecimal,
  wireBigintSchema,
  wireDateSchema,
  wireDecimalSchema,
  wireTimestampSchema,
} from '../src/index.js';

describe('wire encodings', () => {
  it('round-trips int64 bigint exactly', () => {
    for (const n of [0n, -1n, 2n ** 63n - 1n, -(2n ** 63n), 9007199254740993n]) {
      expect(decodeBigint(encodeBigint(n))).toBe(n);
    }
    expect(() => encodeBigint(2n ** 63n)).toThrow(PlatformError);
    for (const bad of ['01', '-0', '1.0', '9223372036854775808', '', ' 1', '1e3']) {
      expect(wireBigintSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('normalizes decimals without floating point', () => {
    expect(normalizeDecimal('007.500')).toBe('7.5');
    expect(normalizeDecimal('+1.0')).toBe('1');
    expect(normalizeDecimal('-0.00')).toBe('0');
    expect(normalizeDecimal('0.1000000000000000000000001')).toBe('0.1000000000000000000000001');
    expect(normalizeDecimal('123456789012345678901234567890.10')).toBe(
      '123456789012345678901234567890.1',
    );
    for (const bad of ['1e3', 'NaN', '1.2.3', '', '.5', 'Infinity']) {
      expect(() => normalizeDecimal(bad), bad).toThrow(PlatformError);
    }
    expect(wireDecimalSchema.safeParse('1.50').success).toBe(false);
    expect(wireDecimalSchema.safeParse('-0').success).toBe(false);
    expect(wireDecimalSchema.safeParse('1.5').success).toBe(true);
  });

  it('validates timestamps as exact UTC instants', () => {
    const d = new Date('2024-02-29T12:34:56.789Z');
    expect(encodeTimestamp(d)).toBe('2024-02-29T12:34:56.789Z');
    expect(decodeTimestamp(encodeTimestamp(d)).getTime()).toBe(d.getTime());
    for (const bad of [
      '2024-02-30T00:00:00.000Z',
      '2024-02-29T12:34:56Z',
      '2024-02-29T12:34:56.789+00:00',
      'x',
    ]) {
      expect(wireTimestampSchema.safeParse(bad).success, bad).toBe(false);
    }
    expect(() => encodeTimestamp(new Date(NaN))).toThrow(PlatformError);
  });

  it('validates calendar dates', () => {
    expect(wireDateSchema.safeParse('2024-02-29').success).toBe(true);
    expect(wireDateSchema.safeParse('2023-02-29').success).toBe(false);
    expect(wireDateSchema.safeParse('2023-13-01').success).toBe(false);
  });
});
