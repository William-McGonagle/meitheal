import { describe, expect, it } from 'vitest';
import {
  compareVersions,
  isValidRange,
  isValidVersion,
  maxSatisfying,
  parseVersion,
  satisfies,
} from '../src/index.js';

describe('semver', () => {
  it('parses and rejects versions', () => {
    expect(parseVersion('1.2.3-beta.1+build.5')).toMatchObject({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ['beta', 1],
    });
    for (const bad of [
      '1',
      '1.2',
      '01.2.3',
      '1.2.3-01',
      '1.2.3-',
      'v1.2.3',
      '',
      '1.2.3.4',
      '99999999999999999.0.0',
    ]) {
      expect(isValidVersion(bad), bad).toBe(false);
    }
  });

  it('orders per SemVer precedence', () => {
    const ordered = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ];
    for (let i = 0; i < ordered.length - 1; i++) {
      expect(compareVersions(ordered[i]!, ordered[i + 1]!)).toBe(-1);
    }
    expect(compareVersions('1.0.0+a', '1.0.0+b')).toBe(0);
  });

  it.each([
    ['^1.2.3', '1.2.3', true],
    ['^1.2.3', '1.9.0', true],
    ['^1.2.3', '2.0.0', false],
    ['^1.2.3', '1.2.2', false],
    ['^0.2.3', '0.2.9', true],
    ['^0.2.3', '0.3.0', false],
    ['^0.0.3', '0.0.3', true],
    ['^0.0.3', '0.0.4', false],
    ['~1.2.3', '1.2.9', true],
    ['~1.2.3', '1.3.0', false],
    ['~1', '1.9.9', true],
    ['1.x', '1.4.0', true],
    ['1.2', '1.2.9', true],
    ['1.2', '1.3.0', false],
    ['*', '9.9.9', true],
    ['>=1.0.0 <2.0.0', '1.5.0', true],
    ['>=1.0.0 <2.0.0', '2.0.0', false],
    ['>1.2', '1.3.0', true],
    ['>1.2', '1.2.9', false],
    ['<=1.2', '1.2.9', true],
    ['^1.0.0 || ^3.0.0', '3.1.0', true],
    ['^1.0.0 || ^3.0.0', '2.0.0', false],
    ['=1.2.3', '1.2.3', true],
    ['1.2.3', '1.2.4', false],
    ['^1.0.0', '1.5.0-beta.1', false],
    ['^1.5.0-beta.1', '1.5.0-beta.2', true],
    ['^1.5.0-beta.1', '1.5.1-beta.2', false],
  ])('range %s vs %s -> %s', (range, version, expected) => {
    expect(satisfies(version, range)).toBe(expected);
  });

  it('rejects malformed ranges', () => {
    for (const bad of ['', '^', 'abc', '1.x.3', 'x.1', '>=', '^1.2.3.4', '   ']) {
      expect(isValidRange(bad), bad).toBe(false);
    }
  });

  it('matches npm semantics exactly (delegated to the semver package)', () => {
    expect(satisfies('1.5.0', '1.2.3 - 2.3.4')).toBe(true); // hyphen range
    expect(satisfies('2.3.5', '1.2.3 - 2.3.4')).toBe(false);
    expect(satisfies('1.2.3', 'v1.2.3')).toBe(true); // npm accepts a v-prefix inside ranges
    expect(satisfies('1.2.4', '1.2.3 || >=1.2.4 <1.3.0')).toBe(true);
    expect(satisfies('3.0.0-beta.1', '>=3.0.0-alpha.1')).toBe(true);
    expect(satisfies('3.0.0-beta.1', '>=2.0.0')).toBe(false); // pre-release excluded by default, as npm
    expect(satisfies('1.0.0+build', '1.0.0')).toBe(true);
  });

  it('keeps one canonical spelling on the wire', () => {
    for (const bad of ['v1.2.3', '=1.2.3', ' 1.2.3', '1.2.3 ', '']) {
      expect(isValidVersion(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(isValidRange('')).toBe(false); // write "*" explicitly
    expect(isValidRange('*')).toBe(true);
  });

  it('picks the highest satisfying version', () => {
    expect(maxSatisfying(['1.0.0', '1.4.0', 'bad', '2.0.0', '1.5.0-rc.1'], '^1.0.0')).toBe('1.4.0');
    expect(maxSatisfying(['1.0.0'], '^2.0.0')).toBeUndefined();
  });
});
