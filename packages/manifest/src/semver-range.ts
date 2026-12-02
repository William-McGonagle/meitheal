import { PlatformError, isValidVersion, parseVersion } from '@meitheal/contracts';

/**
 * Bounded SemVer range grammar for manifests (stricter than npm):
 *
 *   - exact:          `1.2.3`
 *   - caret:          `^1.2.3`
 *   - tilde:          `~1.2.3`
 *   - comparator:     `>=1.2.3` | `>1.2.3` | `<=1.2.3` | `<1.2.3`
 *   - AND (space):    `>=1.0.0 <2.0.0`  (at most two comparators)
 *
 * Rejected: `||`, `*`, `x`/`X` wildcards, hyphen ranges, leading `v`/`=`, empty, whitespace-padded.
 */

const MAX_LENGTH = 256;

const VERSION_CORE =
  '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)' +
  '(?:-((?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?' +
  '(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?';

const EXACT_RE = new RegExp(`^${VERSION_CORE}$`);
const CARET_RE = new RegExp(`^\\^(${VERSION_CORE})$`);
const TILDE_RE = new RegExp(`^~(${VERSION_CORE})$`);
const COMP_RE = new RegExp(`^(>=|>|<=|<)(${VERSION_CORE})$`);

export type BoundedRangeAtom =
  | { readonly kind: 'exact'; readonly version: string }
  | { readonly kind: 'caret'; readonly version: string }
  | { readonly kind: 'tilde'; readonly version: string }
  | {
      readonly kind: 'comparator';
      readonly op: '>=' | '>' | '<=' | '<';
      readonly version: string;
    };

export interface ParsedBoundedRange {
  readonly raw: string;
  readonly atoms: readonly BoundedRangeAtom[];
}

function truncate(s: string): string {
  return s.length > 64 ? `${s.slice(0, 64)}…` : s;
}

function parseAtom(token: string): BoundedRangeAtom | null {
  if (EXACT_RE.test(token)) {
    if (!isValidVersion(token)) return null;
    return { kind: 'exact', version: token };
  }
  const caret = CARET_RE.exec(token);
  if (caret) {
    const version = caret[1]!;
    if (!isValidVersion(version)) return null;
    return { kind: 'caret', version };
  }
  const tilde = TILDE_RE.exec(token);
  if (tilde) {
    const version = tilde[1]!;
    if (!isValidVersion(version)) return null;
    return { kind: 'tilde', version };
  }
  const comp = COMP_RE.exec(token);
  if (comp) {
    const op = comp[1] as '>=' | '>' | '<=' | '<';
    const version = comp[2]!;
    if (!isValidVersion(version)) return null;
    return { kind: 'comparator', op, version };
  }
  return null;
}

/** Parse a bounded manifest range. Throws VALIDATION_FAILED on rejection. */
export function parseBoundedRange(range: string): ParsedBoundedRange {
  if (typeof range !== 'string' || range.length === 0 || range.length > MAX_LENGTH) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `Invalid bounded version range: ${truncate(String(range))}`,
    );
  }
  if (range !== range.trim()) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `Invalid bounded version range (whitespace): ${truncate(range)}`,
    );
  }
  if (range.includes('||') || range.includes('*') || /[xX]/.test(range.split(/[.\-+]/)[0] ?? '')) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `Invalid bounded version range (disallowed syntax): ${truncate(range)}`,
    );
  }
  // Reject hyphen ranges like "1.0.0 - 2.0.0"
  if (/\s-\s/.test(range)) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `Invalid bounded version range (hyphen): ${truncate(range)}`,
    );
  }

  const tokens = range.split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0 || tokens.length > 2) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `Invalid bounded version range: ${truncate(range)}`,
    );
  }

  const atoms: BoundedRangeAtom[] = [];
  for (const token of tokens) {
    const atom = parseAtom(token);
    if (!atom) {
      throw new PlatformError(
        'VALIDATION_FAILED',
        `Invalid bounded version range token: ${truncate(token)}`,
      );
    }
    // Multi-token ranges may only combine comparators (AND).
    if (tokens.length === 2 && atom.kind !== 'comparator') {
      throw new PlatformError(
        'VALIDATION_FAILED',
        `Invalid bounded version range (AND requires comparators): ${truncate(range)}`,
      );
    }
    atoms.push(atom);
  }

  return { raw: range, atoms };
}

/**
 * Lowest version a bounded range names (`^1.2.0` → `1.2.0`, `<2.0.0` → `0.0.0`).
 * Used to decide which interface adapter keeps an old extension working; it is a floor, not a
 * satisfiability proof, so `>1.0.0` conservatively reports `1.0.0`.
 */
export function minVersionOfRange(range: string): string {
  const parsed = parseBoundedRange(range);
  for (const atom of parsed.atoms) {
    if (atom.kind !== 'comparator') return atom.version;
    if (atom.op === '>=' || atom.op === '>') return atom.version;
  }
  return '0.0.0';
}

export function isValidBoundedRange(range: string): boolean {
  try {
    parseBoundedRange(range);
    return true;
  } catch {
    return false;
  }
}

function cmp(a: string, b: string): -1 | 0 | 1 {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  // Pre-release: empty (release) > any pre-release (npm precedence simplified for equality checks).
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const n = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < n; i++) {
    const x = aPre[i];
    const y = bPre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = typeof x === 'number';
    const yn = typeof y === 'number';
    if (xn && yn) return x < y ? -1 : 1;
    if (xn) return -1;
    if (yn) return 1;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

function satisfiesAtom(version: string, atom: BoundedRangeAtom): boolean {
  switch (atom.kind) {
    case 'exact':
      return cmp(version, atom.version) === 0;
    case 'caret': {
      // ^1.2.3 := >=1.2.3 <2.0.0-0 ; ^0.2.3 := >=0.2.3 <0.3.0-0 ; ^0.0.3 := >=0.0.3 <0.0.4-0
      const v = parseVersion(atom.version);
      if (cmp(version, atom.version) < 0) return false;
      if (v.major > 0) {
        return parseVersion(version).major === v.major;
      }
      if (v.minor > 0) {
        const pv = parseVersion(version);
        return pv.major === 0 && pv.minor === v.minor;
      }
      const pv = parseVersion(version);
      return pv.major === 0 && pv.minor === 0 && pv.patch === v.patch;
    }
    case 'tilde': {
      // ~1.2.3 := >=1.2.3 <1.3.0-0
      if (cmp(version, atom.version) < 0) return false;
      const v = parseVersion(atom.version);
      const pv = parseVersion(version);
      return pv.major === v.major && pv.minor === v.minor;
    }
    case 'comparator': {
      const c = cmp(version, atom.version);
      switch (atom.op) {
        case '>=':
          return c >= 0;
        case '>':
          return c > 0;
        case '<=':
          return c <= 0;
        case '<':
          return c < 0;
      }
    }
  }
}

/**
 * True if `version` satisfies the bounded `range`.
 * Pre-releases only match exact / comparator ranges that explicitly include them
 * (caret/tilde never match a different pre-release than the range base when major/minor/patch match
 * via the same rules as above — releases matching caret/tilde exclude pre-releases of higher versions).
 */
export function satisfies(version: string, range: string | ParsedBoundedRange): boolean {
  if (!isValidVersion(version)) {
    throw new PlatformError(
      'VALIDATION_FAILED',
      `Invalid semantic version: ${truncate(String(version))}`,
    );
  }
  const parsed = typeof range === 'string' ? parseBoundedRange(range) : range;
  // npm-like: a version with prerelease only satisfies a range if the range explicitly
  // mentions a matching prerelease tuple for the same major.minor.patch — simplified:
  // for caret/tilde, reject prerelease versions unless the range version itself is prerelease
  // and version >= range with same major (caret) / major.minor (tilde).
  const ver = parseVersion(version);
  if (ver.prerelease.length > 0) {
    for (const atom of parsed.atoms) {
      if (atom.kind === 'caret' || atom.kind === 'tilde') {
        const base = parseVersion(atom.version);
        if (base.prerelease.length === 0) return false;
      }
    }
  }
  return parsed.atoms.every((atom) => satisfiesAtom(version, atom));
}
