import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { CompilerError, diagnostic, type CompilerDiagnostic } from './errors.js';
import { sha256Sync } from './hash.js';
import { resolveInsideRoot } from './paths.js';

/**
 * Conventional application directories (present as dirs when used).
 * `schemas`, `functions`, `interfaces`, `events`, `workflows` and `api` ARE scanned for
 * definitions / HTTP routes (ADR-0013), alongside `routes` and `slots` (ADR-0010).
 */
export const CONVENTIONAL_DIRS = [
  'schemas',
  'functions',
  'interfaces',
  'events',
  'workflows',
  'migrations',
  'tests',
  'routes',
  'slots',
  'api',
] as const;

export type ConventionalDir = (typeof CONVENTIONAL_DIRS)[number];

const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock'] as const;

export interface ProjectLayout {
  readonly rootDir: string;
  readonly appEntry: string;
  readonly packageJsonPath: string;
  readonly lockfilePath: string;
  readonly lockfileName: (typeof LOCKFILES)[number];
  readonly dirs: Readonly<Partial<Record<ConventionalDir, string>>>;
  /** Relative path used for generated types: `generated/platform`. */
  readonly generatedDir: string;
}

function findLockfile(rootDir: string): {
  path: string;
  name: (typeof LOCKFILES)[number];
} {
  const found: { path: string; name: (typeof LOCKFILES)[number] }[] = [];
  for (const name of LOCKFILES) {
    const p = join(rootDir, name);
    if (existsSync(p) && statSync(p).isFile()) {
      found.push({ path: p, name });
    }
  }
  if (found.length === 0) {
    throw new CompilerError('VALIDATION_FAILED', 'project lockfile is required for build', {
      diagnostics: [
        diagnostic(
          'error',
          'LOCKFILE_MISSING',
          'expected pnpm-lock.yaml, package-lock.json, or yarn.lock',
        ),
      ],
    });
  }
  if (found.length > 1) {
    throw new CompilerError('VALIDATION_FAILED', 'ambiguous lockfile', {
      diagnostics: [
        diagnostic(
          'error',
          'LOCKFILE_AMBIGUOUS',
          `multiple lockfiles present: ${found.map((f) => f.name).join(', ')}`,
        ),
      ],
    });
  }
  return found[0]!;
}

/**
 * Resolve the conventional app tree with explicit entry points.
 * Only validates layout presence; definition discovery happens in extract/compile (ADR-0013).
 */
export function resolveProject(dir: string): ProjectLayout {
  const diagnostics: CompilerDiagnostic[] = [];
  if (typeof dir !== 'string' || dir.length === 0) {
    throw new CompilerError('VALIDATION_FAILED', 'project directory is required');
  }
  if (dir.includes('\0')) {
    throw new CompilerError('VALIDATION_FAILED', 'project directory contains NUL', {
      diagnostics: [diagnostic('error', 'PATH_NUL', 'project directory contains NUL')],
    });
  }

  let rootDir: string;
  try {
    rootDir = realpathSync(resolve(dir));
  } catch {
    throw new CompilerError('NOT_FOUND', `project directory not found: ${dir}`, {
      diagnostics: [diagnostic('error', 'PROJECT_MISSING', `directory not found: ${dir}`)],
    });
  }

  if (!statSync(rootDir).isDirectory()) {
    throw new CompilerError('VALIDATION_FAILED', 'project path is not a directory', {
      diagnostics: [diagnostic('error', 'PROJECT_NOT_DIR', 'project path is not a directory')],
    });
  }

  const packageJsonPath = join(rootDir, 'package.json');
  if (!existsSync(packageJsonPath) || !statSync(packageJsonPath).isFile()) {
    diagnostics.push(
      diagnostic('error', 'PACKAGE_JSON_MISSING', 'package.json is required at project root'),
    );
  }

  const appCandidates = ['app.ts', 'app.tsx', 'app.js', 'app.mjs'];
  const appFound = appCandidates.filter((name) => {
    const p = join(rootDir, name);
    return existsSync(p) && statSync(p).isFile();
  });
  if (appFound.length === 0) {
    diagnostics.push(
      diagnostic(
        'error',
        'APP_ENTRY_MISSING',
        'explicit entry app.ts (or app.tsx/app.js/app.mjs) is required at project root',
      ),
    );
  } else if (appFound.length > 1) {
    diagnostics.push(
      diagnostic(
        'error',
        'APP_ENTRY_AMBIGUOUS',
        `multiple app entries: ${appFound.join(', ')}; keep a single explicit entry`,
      ),
    );
  }

  if (diagnostics.length > 0) {
    throw new CompilerError('VALIDATION_FAILED', 'invalid project layout', { diagnostics });
  }

  const lock = findLockfile(rootDir);
  const appEntry = join(rootDir, appFound[0]!);

  const dirs: Partial<Record<ConventionalDir, string>> = {};
  for (const name of CONVENTIONAL_DIRS) {
    const p = join(rootDir, name);
    if (existsSync(p)) {
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        // Ensure symlink target stays inside root
        resolveInsideRoot(rootDir, name, { checkSymlink: true, label: name });
      }
      if (!statSync(p).isDirectory()) {
        throw new CompilerError('VALIDATION_FAILED', `${name} must be a directory when present`, {
          diagnostics: [
            diagnostic(
              'error',
              'CONVENTIONAL_DIR_INVALID',
              `${name} exists but is not a directory`,
            ),
          ],
        });
      }
      dirs[name] = p;
    }
  }

  return {
    rootDir,
    appEntry,
    packageJsonPath,
    lockfilePath: lock.path,
    lockfileName: lock.name,
    dirs,
    generatedDir: join(rootDir, 'generated', 'platform'),
  };
}

const SOURCE_EXCLUDE_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.turbo',
  '.platform',
  '.platform-build',
  'generated',
]);

function walkSourceFiles(rootDir: string): string[] {
  const out: string[] = [];
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    // Stable order
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (ent.name.startsWith('.') && ent.name !== '.gitignore') {
        if (SOURCE_EXCLUDE_DIR_NAMES.has(ent.name)) continue;
        // skip other dotdirs like .tmp
        if (ent.isDirectory() || ent.isSymbolicLink()) continue;
      }
      if (SOURCE_EXCLUDE_DIR_NAMES.has(ent.name)) continue;
      const full = join(current, ent.name);
      if (ent.isSymbolicLink()) {
        // Do not follow symlinks for source digest (avoid escape / cycles)
        continue;
      }
      if (ent.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (ent.isFile()) {
        out.push(full);
      }
    }
  }
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/**
 * Content digest of project sources + lockfile (excludes node_modules/.git/build/generated).
 * Used for trust approval binding and artifact provenance `sourceDigest`.
 */
export async function computeSourceDigest(project: ProjectLayout): Promise<string> {
  const files = walkSourceFiles(project.rootDir);
  // Always include lockfile explicitly (may already be in walk)
  const paths = new Set(files);
  paths.add(project.lockfilePath);
  paths.add(project.packageJsonPath);
  const sorted = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const parts: string[] = [];
  for (const abs of sorted) {
    const rel = relative(project.rootDir, abs).split(sep).join('/');
    if (rel.startsWith('..')) continue;
    let content: Buffer;
    try {
      content = readFileSync(abs);
    } catch {
      continue;
    }
    const fileDigest = sha256Sync(content);
    parts.push(`${rel}:${fileDigest}`);
  }
  return sha256Sync(parts.join('\n'));
}

export function readPackageName(project: ProjectLayout): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(project.packageJsonPath, 'utf8')) as {
      name?: unknown;
    };
    return typeof raw.name === 'string' ? raw.name : undefined;
  } catch {
    return undefined;
  }
}

export function packageJsonBasename(path: string): string {
  return basename(path);
}
