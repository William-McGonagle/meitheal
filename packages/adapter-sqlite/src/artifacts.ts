import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  lstatSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, type Digest } from '@meitheal/contracts';
import type { Clock } from './identity.js';

const systemClock: Clock = { now: () => new Date() };
const iso = (d: Date): string => d.toISOString();

/**
 * Content-addressed artifact store under `<artifactsRoot>/<digest-hex>/`.
 * Adapter-sqlite does not depend on `@meitheal/compiler`: callers supply a
 * validated source directory and this helper copies it atomically into the store.
 */

export function artifactRelativePath(digest: Digest): string {
  return digest.slice('sha256:'.length);
}

function assertDigest(digest: string): Digest {
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new PlatformError('VALIDATION_FAILED', 'artifact digest must be sha256:<hex>');
  }
  return digest as Digest;
}

function dirSizeBytes(root: string): number {
  let total = 0;
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else total += st.size;
    }
  };
  walk(root);
  return total;
}

/** Hash a directory tree (sorted relative paths + contents) for verification. */
export function digestArtifactTree(sourceDir: string): Digest {
  const root = resolve(sourceDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new PlatformError('VALIDATION_FAILED', 'artifact source must be a directory');
  }
  const files: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === '.' || name === '..') continue;
      const p = join(dir, name);
      const resolved = resolve(p);
      if (!resolved.startsWith(root + sep) && resolved !== root) {
        throw new PlatformError('VALIDATION_FAILED', 'artifact tree contains path escape');
      }
      const r = rel.length === 0 ? name : `${rel}/${name}`;
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        throw new PlatformError('VALIDATION_FAILED', 'artifact tree must not contain symlinks');
      }
      if (st.isDirectory()) walk(p, r);
      else files.push(r);
    }
  };
  walk(root, '');
  files.sort();
  const h = createHash('sha256');
  for (const rel of files) {
    h.update(rel, 'utf8');
    h.update('\0');
    h.update(readFileSync(join(root, rel)));
    h.update('\0');
  }
  return `sha256:${h.digest('hex')}` as Digest;
}

export interface StoreArtifactOptions {
  readonly control: DatabaseSync;
  /** Absolute path to `.platform/artifacts` (or equivalent). */
  readonly artifactsRoot: string;
  /** Validated source directory to copy. */
  readonly sourceDir: string;
  /** Expected digest; if omitted, computed from the tree. */
  readonly expectedDigest?: Digest;
  readonly clock?: Clock;
}

export interface StoredArtifact {
  readonly digest: Digest;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly sizeBytes: number;
}

/**
 * Copy a validated artifact directory into the content-addressed store atomically
 * (write to staging, then rename). Idempotent for the same digest.
 */
export function storeArtifactTree(options: StoreArtifactOptions): StoredArtifact {
  const clock = options.clock ?? systemClock;
  const computed = digestArtifactTree(options.sourceDir);
  const digest = assertDigest(options.expectedDigest ?? computed);
  if (options.expectedDigest !== undefined && computed !== digest) {
    throw new PlatformError('CONFLICT', 'artifact tree digest mismatch', {
      details: { expected: digest, actual: computed },
    });
  }
  const relativePath = artifactRelativePath(digest);
  const target = join(options.artifactsRoot, relativePath);
  mkdirSync(options.artifactsRoot, { recursive: true });
  try {
    chmodSync(options.artifactsRoot, 0o700);
  } catch {
    /* best-effort */
  }

  if (!existsSync(target)) {
    const stagingParent = join(options.artifactsRoot, '.staging');
    mkdirSync(stagingParent, { recursive: true });
    const staging = mkdtempSync(join(stagingParent, 'art-'));
    try {
      cpSync(options.sourceDir, staging, { recursive: true });
      writeFileSync(join(staging, '.artifact'), digest, 'utf8');
      renameSync(staging, target);
      try {
        chmodSync(target, 0o700);
      } catch {
        /* best-effort */
      }
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      throw err;
    }
  }

  const sizeBytes = dirSizeBytes(target);
  const createdAt = iso(clock.now());
  options.control
    .prepare(
      `INSERT INTO artifacts (digest, relative_path, size_bytes, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(digest) DO NOTHING`,
    )
    .run(digest, relativePath, sizeBytes, createdAt);

  return { digest, relativePath, absolutePath: target, sizeBytes };
}

export function loadArtifactPath(artifactsRoot: string, digest: Digest): string | undefined {
  const d = assertDigest(digest);
  const path = join(artifactsRoot, artifactRelativePath(d));
  if (!existsSync(path)) return undefined;
  return path;
}

export function getArtifactRecord(
  control: DatabaseSync,
  digest: Digest,
): { digest: Digest; relativePath: string; sizeBytes: number; createdAt: string } | undefined {
  const row = control
    .prepare(`SELECT digest, relative_path, size_bytes, created_at FROM artifacts WHERE digest = ?`)
    .get(assertDigest(digest)) as
    { digest: string; relative_path: string; size_bytes: number; created_at: string } | undefined;
  if (!row) return undefined;
  return {
    digest: row.digest as Digest,
    relativePath: row.relative_path,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
  };
}

export function ensureParentDir(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
}

export function randomStagingName(): string {
  return `stg_${randomBytes(8).toString('hex')}`;
}
