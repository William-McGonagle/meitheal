import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const COMPILER_PACKAGE_NAME = '@meitheal/compiler';

export const GENERATED_RELATIVE_DIR = 'generated/platform';

/** Artifact format version. */
export const ARTIFACT_VERSION = 1 as const;

/** Default extraction timeout. */
export const DEFAULT_EXTRACT_TIMEOUT_MS = 30_000;

/** Max extractor stdout/stderr captured. */
export const MAX_EXTRACT_OUTPUT_BYTES = 256_000;

/** Max manifest result file size. */
export const MAX_EXTRACT_RESULT_BYTES = 8_000_000;

/** Archive safety limits. */
export const ARCHIVE_MAX_ENTRIES = 10_000;
export const ARCHIVE_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const ARCHIVE_MAX_PATH_LENGTH = 512;
export const ARCHIVE_MAX_DEPTH = 32;
export const ARCHIVE_MAX_ENTRY_BYTES = 32 * 1024 * 1024;

/**
 * Privileged packages that must never be bundled into an application artifact.
 * Portability / packaging rule — not a sandbox.
 */
export const PRIVILEGED_PACKAGE_PATTERNS: readonly RegExp[] = [
  /^@meitheal\/core$/,
  /^@meitheal\/adapter-/,
  /^@meitheal\/local-runner$/,
  /^@meitheal\/local-shell$/,
  /^@meitheal\/compiler$/,
  /^@meitheal\/testkit$/,
  /^@meitheal\/conformance$/,
  /^@meitheal\/ui-renderer$/,
  /^@meitheal\/typegen$/,
];

/** Node built-ins rejected for Worker-compatible app bundles (portability). */
export const FORBIDDEN_NODE_BUILTINS = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'path/posix',
  'path/win32',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'stream/promises',
  'string_decoder',
  'sys',
  'timers',
  'timers/promises',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'util/types',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]);

/** Portability rule identifiers (documented; not security guarantees). */
export const PORTABILITY_RULES = {
  NODE_BUILTIN: 'PORTABILITY_NODE_BUILTIN',
  NATIVE_ADDON: 'PORTABILITY_NATIVE_ADDON',
  NATIVE_PACKAGE: 'PORTABILITY_NATIVE_PACKAGE',
  UNSAFE_PATTERN: 'PORTABILITY_UNSAFE_PATTERN',
  DYNAMIC_REQUIRE: 'PORTABILITY_DYNAMIC_REQUIRE',
  PRIVILEGED_IMPORT: 'PRIVILEGED_IMPORT',
} as const;

let cachedCompilerVersion: string | undefined;

export function getCompilerVersion(): string {
  if (cachedCompilerVersion !== undefined) return cachedCompilerVersion;
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = join(here, '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    cachedCompilerVersion = typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    cachedCompilerVersion = '0.0.0';
  }
  return cachedCompilerVersion;
}

/** Whether Node's permission model is usable (denies child_process without allow). */
export const NODE_PERMISSION_SUPPORTED = true;
