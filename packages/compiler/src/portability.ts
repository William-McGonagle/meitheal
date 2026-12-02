import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { builtinModules } from 'node:module';
import type { Metafile, Plugin } from 'esbuild';
import {
  FORBIDDEN_NODE_BUILTINS,
  PORTABILITY_RULES,
  PRIVILEGED_PACKAGE_PATTERNS,
} from './constants.js';
import { diagnostic, type CompilerDiagnostic } from './errors.js';

const NODE_PREFIX = /^node:/;

function packageNameFromPath(pathOrId: string): string | undefined {
  if (pathOrId.startsWith('.') || pathOrId.startsWith('/') || pathOrId.includes('\\')) {
    return undefined;
  }
  if (pathOrId.startsWith('@')) {
    const parts = pathOrId.split('/');
    if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
    return undefined;
  }
  return pathOrId.split('/')[0];
}

function isPrivileged(pkg: string): boolean {
  return PRIVILEGED_PACKAGE_PATTERNS.some((re) => re.test(pkg));
}

function isForbiddenBuiltin(id: string): boolean {
  const bare = id.replace(NODE_PREFIX, '');
  if (FORBIDDEN_NODE_BUILTINS.has(bare)) return true;
  if (builtinModules.includes(bare) || builtinModules.includes(id)) return true;
  if (id.startsWith('node:')) return true;
  return false;
}

const UNSAFE_PATTERNS: readonly {
  readonly id: string;
  readonly re: RegExp;
  readonly msg: string;
}[] = [
  {
    id: PORTABILITY_RULES.UNSAFE_PATTERN,
    re: /\bprocess\.binding\s*\(/,
    msg: 'process.binding() is not portable to Worker runtimes',
  },
  {
    id: PORTABILITY_RULES.UNSAFE_PATTERN,
    re: /\beval\s*\(/,
    msg: 'eval() is rejected by portability checks',
  },
  {
    id: PORTABILITY_RULES.UNSAFE_PATTERN,
    re: /\bnew\s+Function\s*\(/,
    msg: 'new Function() is rejected by portability checks',
  },
  {
    id: PORTABILITY_RULES.DYNAMIC_REQUIRE,
    re: /\brequire\s*\(\s*[^'"`]/,
    msg: 'dynamic require() of non-literals is rejected',
  },
];

function findPackageJson(fromFile: string): string | undefined {
  let dir = dirname(fromFile);
  for (let i = 0; i < 40; i++) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function packageHasNativeSignals(pkgJsonPath: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
      gypfile?: unknown;
      scripts?: Record<string, string>;
      binary?: unknown;
      napi_versions?: unknown;
    };
    if (raw.gypfile === true) return 'package.json gypfile:true';
    if (existsSync(join(dirname(pkgJsonPath), 'binding.gyp'))) return 'binding.gyp present';
    if (raw.binary !== undefined || raw.napi_versions !== undefined)
      return 'native binary metadata';
    const scripts = raw.scripts ?? {};
    for (const key of ['install', 'preinstall', 'postinstall'] as const) {
      const s = scripts[key];
      if (typeof s === 'string' && s.trim().length > 0) {
        return `package script "${key}"`;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface PortabilityState {
  readonly diagnostics: CompilerDiagnostic[];
}

/**
 * esbuild plugin implementing import-time portability checks (NOT security guarantees).
 * Static source patterns are scanned separately via {@link scanSourcesForUnsafePatterns}.
 */
export function createPortabilityPlugin(state: PortabilityState): Plugin {
  const importerOf = new Map<string, string>();

  return {
    name: 'platform-portability',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return undefined;
        if (args.importer) {
          importerOf.set(args.path, args.importer);
        }
        const chain = buildImportChain(args.importer || args.path, args.path, importerOf);

        if (args.path.endsWith('.node') || args.path.includes('.node?')) {
          state.diagnostics.push(
            diagnostic(
              'error',
              PORTABILITY_RULES.NATIVE_ADDON,
              `native addon import rejected: ${args.path}`,
              {
                file: args.importer || args.path,
                ruleId: PORTABILITY_RULES.NATIVE_ADDON,
                importChain: chain,
              },
            ),
          );
          return { path: args.path, external: true };
        }

        if (isForbiddenBuiltin(args.path)) {
          state.diagnostics.push(
            diagnostic(
              'error',
              PORTABILITY_RULES.NODE_BUILTIN,
              `Node built-in import rejected: ${args.path}`,
              {
                ...(args.importer ? { file: args.importer } : {}),
                ruleId: PORTABILITY_RULES.NODE_BUILTIN,
                importChain: chain,
              },
            ),
          );
          return { path: args.path, external: true };
        }

        const pkg = packageNameFromPath(args.path);
        if (pkg !== undefined && isPrivileged(pkg)) {
          state.diagnostics.push(
            diagnostic(
              'error',
              PORTABILITY_RULES.PRIVILEGED_IMPORT,
              `privileged platform package must not be bundled: ${pkg}`,
              {
                ...(args.importer ? { file: args.importer } : {}),
                ruleId: PORTABILITY_RULES.PRIVILEGED_IMPORT,
                importChain: chain,
              },
            ),
          );
          return { path: args.path, external: true };
        }

        return undefined;
      });
    },
  };
}

function buildImportChain(
  importer: string,
  target: string,
  importerOf: Map<string, string>,
): string[] {
  const chain: string[] = [target];
  let current: string | undefined = importer;
  const seen = new Set<string>();
  while (current && !seen.has(current) && chain.length < 32) {
    seen.add(current);
    chain.unshift(current);
    current = importerOf.get(current);
  }
  return chain;
}

/**
 * Scan project TypeScript/JavaScript sources for eval / dynamic require / process.binding.
 * Also flags node_modules packages that declare native install signals when imported paths appear.
 */
export function scanSourcesForUnsafePatterns(
  rootDir: string,
  entryFiles: readonly string[],
): CompilerDiagnostic[] {
  const out: CompilerDiagnostic[] = [];
  const skip = new Set([
    'node_modules',
    '.git',
    'dist',
    'build',
    'coverage',
    '.turbo',
    '.platform',
    'generated',
  ]);
  const files = new Set<string>(entryFiles);

  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (skip.has(ent.name) || ent.name.startsWith('.')) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && /\.[cm]?[jt]sx?$/.test(ent.name)) {
        files.add(full);
      }
    }
  }

  for (const file of files) {
    let source: string;
    try {
      if (!statSync(file).isFile()) continue;
      source = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const pat of UNSAFE_PATTERNS) {
      if (pat.re.test(source)) {
        out.push(
          diagnostic('error', pat.id, pat.msg, {
            file,
            ruleId: pat.id,
            importChain: [file],
          }),
        );
      }
    }
    if (file.includes(`${join('node_modules')}`) || file.includes('node_modules/')) {
      const pkgJson = findPackageJson(file);
      if (pkgJson !== undefined) {
        const reason = packageHasNativeSignals(pkgJson);
        if (reason !== undefined) {
          out.push(
            diagnostic(
              'error',
              PORTABILITY_RULES.NATIVE_PACKAGE,
              `native/install-script package flagged (${reason}): ${pkgJson}`,
              {
                file,
                ruleId: PORTABILITY_RULES.NATIVE_PACKAGE,
                importChain: [file],
              },
            ),
          );
        }
      }
    }
  }
  return out;
}

/**
 * Secondary pass over esbuild metafile inputs/imports for builtins and .node files.
 */
export function analyzeMetafilePortability(metafile: Metafile): CompilerDiagnostic[] {
  const out: CompilerDiagnostic[] = [];
  for (const [file, input] of Object.entries(metafile.inputs)) {
    for (const imp of input.imports) {
      const path = imp.path;
      if (path.endsWith('.node')) {
        out.push(
          diagnostic('error', PORTABILITY_RULES.NATIVE_ADDON, `native addon in metafile: ${path}`, {
            file,
            ruleId: PORTABILITY_RULES.NATIVE_ADDON,
            importChain: [file, path],
          }),
        );
      }
      if (isForbiddenBuiltin(path)) {
        out.push(
          diagnostic(
            'error',
            PORTABILITY_RULES.NODE_BUILTIN,
            `Node built-in in metafile: ${path}`,
            { file, ruleId: PORTABILITY_RULES.NODE_BUILTIN, importChain: [file, path] },
          ),
        );
      }
      const pkg = packageNameFromPath(path);
      if (pkg !== undefined && isPrivileged(pkg)) {
        out.push(
          diagnostic(
            'error',
            PORTABILITY_RULES.PRIVILEGED_IMPORT,
            `privileged import in metafile: ${pkg}`,
            { file, ruleId: PORTABILITY_RULES.PRIVILEGED_IMPORT, importChain: [file, path] },
          ),
        );
      }
    }
  }
  return out;
}
