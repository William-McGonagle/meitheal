import parseFn from 'semver/functions/parse.js';
import compareFn from 'semver/functions/compare.js';
import satisfiesFn from 'semver/functions/satisfies.js';
import maxSatisfyingFn from 'semver/ranges/max-satisfying.js';
import RangeClass from 'semver/classes/range.js';
import { z } from 'zod';
import { PlatformError } from './errors.js';

/**
 * Versioning is identical to npm: this module delegates all parsing, ordering and range matching to the
 * `semver` package (the implementation npm itself uses), so `^`, `~`, hyphen ranges, x-ranges, `||`,
 * and pre-release exclusion behave exactly as in package.json dependency ranges.
 *
 * Wire hygiene on top of npm semantics (so equal versions always have one spelling):
 *   - versions must be canonical: no leading "v"/"=", no surrounding whitespace, <= 256 chars
 *   - ranges must be non-empty and <= 256 chars (npm treats "" as "*"; on the wire write "*" explicitly)
 */

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly (string | number)[];
  build: readonly string[];
}

const MAX_LENGTH = 256;

function truncate(s: string): string {
  return s.length > 64 ? `${s.slice(0, 64)}…` : s;
}

function parseOrNull(input: string): SemVer | null {
  if (typeof input !== 'string' || input.length === 0 || input.length > MAX_LENGTH) return null;
  if (input !== input.trim() || !/^\d/.test(input)) return null;
  const parsed = parseFn(input, { loose: false });
  if (!parsed) return null;
  return {
    major: parsed.major,
    minor: parsed.minor,
    patch: parsed.patch,
    prerelease: [...parsed.prerelease],
    build: [...parsed.build],
  };
}

export function isValidVersion(input: string): boolean {
  return parseOrNull(input) !== null;
}

export function parseVersion(input: string): SemVer {
  const parsed = parseOrNull(input);
  if (!parsed)
    throw new PlatformError(
      'VALIDATION_FAILED',
      `Invalid semantic version: ${truncate(String(input))}`,
    );
  return parsed;
}

export const semverSchema = z
  .string()
  .max(MAX_LENGTH)
  .refine(isValidVersion, 'must be a semantic version')
  .brand<'SemVer'>();
export type SemVerString = z.infer<typeof semverSchema>;

/** npm SemVer precedence. Build metadata is ignored. Inputs must be valid versions. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  parseVersion(a);
  parseVersion(b);
  return compareFn(a, b) as -1 | 0 | 1;
}

export interface ParsedRange {
  readonly raw: string;
  /** Opaque compiled range; use with satisfies(). */
  readonly compiled: unknown;
}

export function parseRange(range: string): ParsedRange {
  if (typeof range !== 'string' || range.trim().length === 0 || range.length > MAX_LENGTH) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `Invalid version range: ${truncate(String(range))}`,
    );
  }
  try {
    return { raw: range, compiled: new RangeClass(range, { loose: false }) };
  } catch {
    throw new PlatformError('VALIDATION_FAILED', `Invalid version range: ${truncate(range)}`);
  }
}

export function isValidRange(range: string): boolean {
  try {
    parseRange(range);
    return true;
  } catch {
    return false;
  }
}

export const versionRangeSchema = z
  .string()
  .max(MAX_LENGTH)
  .refine(isValidRange, 'must be a valid version range')
  .brand<'VersionRange'>();
export type VersionRange = z.infer<typeof versionRangeSchema>;

/** True if `version` satisfies `range` under npm rules (pre-releases only match when the range opts in). */
export function satisfies(version: string, range: string | ParsedRange): boolean {
  parseVersion(version);
  const parsed = typeof range === 'string' ? parseRange(range) : range;
  return satisfiesFn(version, parsed.compiled as InstanceType<typeof RangeClass>);
}

/** Highest version in `versions` satisfying `range`, or undefined. Invalid versions are ignored. */
export function maxSatisfying(versions: readonly string[], range: string): string | undefined {
  const parsed = parseRange(range);
  const valid = versions.filter(isValidVersion);
  return maxSatisfyingFn(valid, parsed.compiled as InstanceType<typeof RangeClass>) ?? undefined;
}
