import { describe, expect, it } from 'vitest';
import { isValidBoundedRange, parseBoundedRange, satisfies } from '../src/index.js';

describe('bounded semver range', () => {
  it('accepts exact versions', () => {
    expect(isValidBoundedRange('1.2.3')).toBe(true);
    expect(parseBoundedRange('1.2.3').atoms[0]).toEqual({ kind: 'exact', version: '1.2.3' });
  });

  it('accepts caret and tilde', () => {
    expect(isValidBoundedRange('^1.2.3')).toBe(true);
    expect(isValidBoundedRange('~1.2.3')).toBe(true);
  });

  it('accepts comparators', () => {
    expect(isValidBoundedRange('>=1.0.0')).toBe(true);
    expect(isValidBoundedRange('<2.0.0')).toBe(true);
    expect(isValidBoundedRange('>=1.0.0 <2.0.0')).toBe(true);
  });

  it('rejects || unions', () => {
    expect(isValidBoundedRange('^1.0.0 || ^2.0.0')).toBe(false);
  });

  it('rejects wildcards and hyphen ranges', () => {
    expect(isValidBoundedRange('*')).toBe(false);
    expect(isValidBoundedRange('1.x')).toBe(false);
    expect(isValidBoundedRange('1.0.0 - 2.0.0')).toBe(false);
  });

  it('rejects empty / whitespace-padded / oversized', () => {
    expect(isValidBoundedRange('')).toBe(false);
    expect(isValidBoundedRange(' 1.0.0')).toBe(false);
    expect(isValidBoundedRange('1.0.0 ')).toBe(false);
    expect(isValidBoundedRange('a'.repeat(300))).toBe(false);
  });

  it('satisfies exact', () => {
    expect(satisfies('1.2.3', '1.2.3')).toBe(true);
    expect(satisfies('1.2.4', '1.2.3')).toBe(false);
  });

  it('satisfies caret major', () => {
    expect(satisfies('1.2.3', '^1.2.0')).toBe(true);
    expect(satisfies('1.9.9', '^1.2.0')).toBe(true);
    expect(satisfies('2.0.0', '^1.2.0')).toBe(false);
    expect(satisfies('1.1.9', '^1.2.0')).toBe(false);
  });

  it('satisfies caret 0.x', () => {
    expect(satisfies('0.2.5', '^0.2.3')).toBe(true);
    expect(satisfies('0.3.0', '^0.2.3')).toBe(false);
    expect(satisfies('0.0.4', '^0.0.3')).toBe(false);
    expect(satisfies('0.0.3', '^0.0.3')).toBe(true);
  });

  it('satisfies tilde', () => {
    expect(satisfies('1.2.9', '~1.2.3')).toBe(true);
    expect(satisfies('1.3.0', '~1.2.3')).toBe(false);
  });

  it('satisfies comparator AND', () => {
    expect(satisfies('1.5.0', '>=1.0.0 <2.0.0')).toBe(true);
    expect(satisfies('2.0.0', '>=1.0.0 <2.0.0')).toBe(false);
    expect(satisfies('0.9.0', '>=1.0.0 <2.0.0')).toBe(false);
  });

  it('satisfies > and <=', () => {
    expect(satisfies('1.0.1', '>1.0.0')).toBe(true);
    expect(satisfies('1.0.0', '>1.0.0')).toBe(false);
    expect(satisfies('1.0.0', '<=1.0.0')).toBe(true);
    expect(satisfies('1.0.1', '<=1.0.0')).toBe(false);
  });

  it('rejects prerelease against non-prerelease caret', () => {
    expect(satisfies('1.2.3-beta.1', '^1.2.0')).toBe(false);
  });

  it('throws on invalid version for satisfies', () => {
    expect(() => satisfies('not-a-version', '^1.0.0')).toThrow();
  });

  it('throws on invalid range parse', () => {
    expect(() => parseBoundedRange('||')).toThrow();
  });
});
