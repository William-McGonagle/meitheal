import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppId, PlatformError } from '@meitheal/contracts';
import { UsageError } from '../cli/cli.js';

/** Pinned versions from the monorepo package.json files (unpublished today). */
export const PINNED_PACKAGE_VERSIONS = {
  '@meitheal/contracts': '0.0.0',
  '@meitheal/sdk': '0.0.0',
  '@meitheal/manifest': '0.0.0',
  '@meitheal/schema': '0.0.0',
  '@meitheal/policy': '0.0.0',
  '@meitheal/workflows': '0.0.0',
  '@meitheal/guest': '0.0.0',
  zod: '4.6.7',
  react: '19.3.1',
  'react-dom': '19.3.1',
  '@types/react': '19.3.3',
  '@types/react-dom': '19.3.0',
  vitest: '5.1.2',
} as const;

export type SdkSourceKind = 'packs' | 'registry' | 'path';

export interface SdkSourceRecord {
  readonly kind: SdkSourceKind;
  /** Absolute path when kind is `path`; otherwise omitted. */
  readonly path?: string;
  readonly recordedAt: string;
}

export interface ScaffoldResult {
  readonly root: string;
  readonly appId: string;
  readonly name: string;
  readonly sdkSource: SdkSourceRecord;
  readonly files: readonly string[];
}

/** Default app SDK packs (no `@meitheal/ui` — protocol UI is opt-in; guests use own HTML/CSS). */
const PLATFORM_PACKAGES = [
  'contracts',
  'sdk',
  'manifest',
  'schema',
  'policy',
  'workflows',
  'guest',
] as const;

function templateRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, '..', '..', 'templates', 'app');
}

function readTemplate(rel: string): string {
  const full = join(templateRoot(), rel);
  if (!existsSync(full)) {
    throw new PlatformError('INTERNAL', `scaffold template missing: ${rel}`);
  }
  return readFileSync(full, 'utf8');
}

function applyPlaceholders(text: string, vars: Readonly<Record<string, string>>): string {
  let out = text;
  for (const [key, value] of Object.entries(vars)) {
    out = out.split(key).join(value);
  }
  return out;
}

function writeText(root: string, rel: string, content: string, written: string[]): void {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  written.push(rel);
}

function copyBinary(root: string, rel: string, written: string[]): void {
  const src = join(templateRoot(), ...rel.split('/'));
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  copyFileSync(src, abs);
  written.push(rel);
}

function tarballName(pkg: string, version: string): string {
  return `meitheal-${pkg}-${version}.tgz`;
}

function buildDependencyMap(sdkSource: SdkSourceRecord): Record<string, string> {
  const v = PINNED_PACKAGE_VERSIONS;
  if (sdkSource.kind === 'registry') {
    return {
      '@meitheal/contracts': v['@meitheal/contracts'],
      '@meitheal/sdk': v['@meitheal/sdk'],
      '@meitheal/manifest': v['@meitheal/manifest'],
      '@meitheal/schema': v['@meitheal/schema'],
      '@meitheal/policy': v['@meitheal/policy'],
      '@meitheal/workflows': v['@meitheal/workflows'],
      '@meitheal/guest': v['@meitheal/guest'],
      zod: v.zod,
      react: v.react,
      'react-dom': v['react-dom'],
    };
  }

  if (sdkSource.kind === 'path' && sdkSource.path !== undefined) {
    const base = sdkSource.path;
    const deps: Record<string, string> = {
      zod: v.zod,
      react: v.react,
      'react-dom': v['react-dom'],
    };
    for (const pkg of PLATFORM_PACKAGES) {
      const version = '0.0.0';
      const tgz = join(base, tarballName(pkg, version));
      const pkgDir = join(base, 'packages', pkg);
      if (existsSync(tgz)) {
        deps[`@meitheal/${pkg}`] = `file:${tgz}`;
      } else if (existsSync(pkgDir)) {
        deps[`@meitheal/${pkg}`] = `file:${pkgDir}`;
      } else {
        deps[`@meitheal/${pkg}`] = `file:${join(base, tarballName(pkg, version))}`;
      }
    }
    return deps;
  }

  // Default packs layout: .platform/packs/*.tgz (pnpm pack style, see check-sdk-consumer.mjs)
  const deps: Record<string, string> = {
    zod: v.zod,
    react: v.react,
    'react-dom': v['react-dom'],
  };
  for (const pkg of PLATFORM_PACKAGES) {
    deps[`@meitheal/${pkg}`] = `file:./.platform/packs/${tarballName(pkg, '0.0.0')}`;
  }
  return deps;
}

/** Optional protocol UI packs — not scaffold direct deps, but `@meitheal/manifest` still depends on ui-protocol. */
const PACKS_TRANSITIVE = ['ui-protocol', 'ui'] as const;

function buildOverrides(deps: Record<string, string>): Record<string, string> {
  // The packed SDK tarballs depend on each other at their own version, which is not on any registry.
  // Every `file:` platform package must therefore override the transitive requirement (npm reads
  // `overrides`, pnpm reads `pnpm.overrides`).
  const overrides: Record<string, string> = {};
  for (const [name, spec] of Object.entries(deps)) {
    if (name.startsWith('@meitheal/') && spec.startsWith('file:')) overrides[name] = spec;
  }
  // Always override optional protocol packs when using local file: packs so install does not
  // hit the public registry for unpublished `@meitheal/ui-protocol` (manifest transitive).
  if (Object.values(deps).some((s) => s.includes('.platform/packs/'))) {
    for (const pkg of PACKS_TRANSITIVE) {
      const name = `@meitheal/${pkg}`;
      if (overrides[name] === undefined) {
        overrides[name] = `file:./.platform/packs/${tarballName(pkg, '0.0.0')}`;
      }
    }
  }
  return overrides;
}

export function parseAppId(raw: string): string {
  const parsed = AppId.safeParse(raw);
  if (!parsed.success) {
    throw new UsageError(
      `invalid app id "${raw}": must be a lowercase dotted slug (e.g. customer-notes)`,
    );
  }
  return parsed.data;
}

export function assertSafeProjectDirectory(candidate: string, cwd: string): string {
  if (candidate.includes('\0')) {
    throw new UsageError('directory path contains NUL');
  }
  if (!isAbsolute(candidate)) {
    const parts = candidate.split(/[/\\]/);
    if (parts.includes('..')) {
      throw new UsageError('directory path must not contain ".."');
    }
  }
  return resolve(cwd, candidate);
}

function directoryIsNonEmpty(dir: string): boolean {
  if (!existsSync(dir)) return false;
  if (!statSync(dir).isDirectory()) {
    throw new PlatformError('VALIDATION_FAILED', `path exists and is not a directory: ${dir}`);
  }
  return readdirSync(dir).length > 0;
}

export function resolveSdkSource(raw: string | undefined, cwd: string): SdkSourceRecord {
  const now = new Date().toISOString();
  if (raw === undefined || raw === 'packs' || raw === '') {
    return { kind: 'packs', recordedAt: now };
  }
  if (raw === 'registry') {
    return { kind: 'registry', recordedAt: now };
  }
  const path = resolve(cwd, raw);
  if (!existsSync(path) || !statSync(path).isDirectory()) {
    throw new UsageError(`--sdk-source path is not a directory: ${raw}`);
  }
  return { kind: 'path', path, recordedAt: now };
}

/**
 * Scaffold a complete app project. Never runs a package manager.
 */
export function scaffoldApp(options: {
  readonly appId: string;
  readonly directory: string;
  readonly name: string;
  readonly sdkSource: SdkSourceRecord;
}): ScaffoldResult {
  const appId = parseAppId(options.appId);
  const root = options.directory;
  if (directoryIsNonEmpty(root)) {
    throw new PlatformError('CONFLICT', `refusing to overwrite non-empty directory: ${root}`);
  }
  mkdirSync(root, { recursive: true });

  const name = options.name.trim().length > 0 ? options.name.trim() : appId;
  const packageName = appId.includes('.') ? appId.replace(/\./g, '-') : appId;
  const vars: Record<string, string> = {
    __APP_ID__: appId,
    __APP_NAME__: name,
    __PACKAGE_NAME__: packageName,
  };

  const written: string[] = [];
  const deps = buildDependencyMap(options.sdkSource);
  const overrides = buildOverrides(deps);

  const packageJson: Record<string, unknown> = {
    name: packageName,
    version: '1.0.0',
    private: true,
    type: 'module',
    scripts: {
      test: 'vitest run',
      typecheck: 'tsc -p tsconfig.json',
    },
    dependencies: deps,
    devDependencies: {
      vitest: PINNED_PACKAGE_VERSIONS.vitest,
      '@types/react': PINNED_PACKAGE_VERSIONS['@types/react'],
      '@types/react-dom': PINNED_PACKAGE_VERSIONS['@types/react-dom'],
    },
    platform: {
      appId,
      sdkSource: options.sdkSource.kind,
      ...(options.sdkSource.path !== undefined ? { sdkSourcePath: options.sdkSource.path } : {}),
    },
  };
  if (Object.keys(overrides).length > 0) {
    packageJson['overrides'] = overrides;
    packageJson['pnpm'] = { overrides };
  }

  writeText(root, 'package.json', `${JSON.stringify(packageJson, null, 2)}\n`, written);
  writeText(
    root,
    'tsconfig.json',
    applyPlaceholders(readTemplate('tsconfig.json.tmpl'), vars),
    written,
  );
  writeText(root, 'app.ts', applyPlaceholders(readTemplate('app.ts.tmpl'), vars), written);
  writeText(root, 'backend.ts', applyPlaceholders(readTemplate('backend.ts.tmpl'), vars), written);
  writeText(
    root,
    'schemas/notes.ts',
    applyPlaceholders(readTemplate('schemas/notes.ts.tmpl'), vars),
    written,
  );
  writeText(
    root,
    'functions/create-note.ts',
    applyPlaceholders(readTemplate('functions/create-note.ts.tmpl'), vars),
    written,
  );
  writeText(
    root,
    'routes/notes/page.tsx',
    applyPlaceholders(readTemplate('routes/notes/page.tsx.tmpl'), vars),
    written,
  );
  writeText(
    root,
    'tests/example.test.ts',
    applyPlaceholders(readTemplate('tests/example.test.ts.tmpl'), vars),
    written,
  );
  writeText(root, 'README.md', applyPlaceholders(readTemplate('README.md.tmpl'), vars), written);
  writeText(root, 'AGENTS.md', applyPlaceholders(readTemplate('AGENTS.md.tmpl'), vars), written);
  // Best-effort: some environments refuse creating `.cursor/` under temp trees.
  try {
    writeText(
      root,
      '.cursor/rules/platform.mdc',
      applyPlaceholders(readTemplate('cursor-rules-platform.mdc.tmpl'), vars),
      written,
    );
  } catch {
    writeText(
      root,
      'cursor-rules-platform.mdc',
      applyPlaceholders(readTemplate('cursor-rules-platform.mdc.tmpl'), vars),
      written,
    );
  }
  writeText(root, '.gitignore', readTemplate('gitignore.tmpl'), written);

  for (const dir of ['interfaces', 'events', 'workflows', 'migrations'] as const) {
    mkdirSync(join(root, dir), { recursive: true });
    copyBinary(root, `${dir}/.gitkeep`, written);
  }
  mkdirSync(join(root, 'schemas'), { recursive: true });
  mkdirSync(join(root, 'functions'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });

  // Minimal lockfile so resolveProject works before the user runs a package manager.
  writeText(
    root,
    'pnpm-lock.yaml',
    [
      "lockfileVersion: '9.0'",
      '',
      'settings:',
      '  autoInstallPeers: true',
      '  excludeLinksFromLockfile: false',
      '',
      'importers:',
      '  .:',
      '    dependencies: {}',
      '',
    ].join('\n'),
    written,
  );

  mkdirSync(join(root, '.platform', 'packs'), { recursive: true });
  writeText(
    root,
    '.platform/scaffold.json',
    `${JSON.stringify(
      {
        appId,
        name,
        sdkSource: options.sdkSource,
        pinnedVersions: PINNED_PACKAGE_VERSIONS,
        createdBy: 'platform app create',
      },
      null,
      2,
    )}\n`,
    written,
  );
  writeText(
    root,
    '.platform/packs/README.md',
    [
      '# SDK packs',
      '',
      'Place `pnpm pack` tarballs here when using the default `packs` sdk-source:',
      '',
      ...PLATFORM_PACKAGES.map(
        (pkg) => `- \`meitheal-${pkg}-0.0.0.tgz\` (from \`packages/${pkg}\`)`,
      ),
      '',
      'Then run `pnpm install` or `npm install` in the project root.',
      'The `platform` CLI never runs a package manager.',
      '',
    ].join('\n'),
    written,
  );

  return {
    root,
    appId,
    name,
    sdkSource: options.sdkSource,
    files: written.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

/** Symlink workspace @meitheal packages into a scaffolded project (test helper pattern). */
export function linkWorkspacePackages(projectDir: string, monorepoRoot: string): void {
  const nm = join(projectDir, 'node_modules', '@meitheal');
  mkdirSync(nm, { recursive: true });
  for (const pkg of PLATFORM_PACKAGES) {
    const target = join(monorepoRoot, 'packages', pkg);
    const link = join(nm, pkg);
    if (existsSync(link) || !existsSync(target)) continue;
    try {
      symlinkSync(target, link, 'dir');
    } catch {
      // ignore races
    }
  }
  const linkThirdParty = (name: string, candidates: readonly string[]) => {
    const link = join(projectDir, 'node_modules', name);
    mkdirSync(dirname(link), { recursive: true });
    if (existsSync(link)) return;
    for (const target of candidates) {
      if (!existsSync(target)) continue;
      try {
        symlinkSync(target, link, 'dir');
      } catch {
        // ignore
      }
      break;
    }
  };
  linkThirdParty('zod', [
    join(monorepoRoot, 'node_modules', 'zod'),
    join(monorepoRoot, 'packages', 'manifest', 'node_modules', 'zod'),
  ]);
  // React guests (ADR-0012) — resolve from workspace or shell install.
  linkThirdParty('react', [
    join(monorepoRoot, 'node_modules', 'react'),
    join(monorepoRoot, 'node_modules', '.pnpm', 'react@19.3.1', 'node_modules', 'react'),
    join(monorepoRoot, 'apps', 'local-shell', 'node_modules', 'react'),
  ]);
  linkThirdParty('react-dom', [
    join(monorepoRoot, 'node_modules', 'react-dom'),
    join(monorepoRoot, 'node_modules', '.pnpm', 'react-dom@19.3.1', 'node_modules', 'react-dom'),
    join(monorepoRoot, 'apps', 'local-shell', 'node_modules', 'react-dom'),
  ]);
  linkThirdParty('@types/react', [
    join(monorepoRoot, 'node_modules', '@types', 'react'),
    join(
      monorepoRoot,
      'node_modules',
      '.pnpm',
      '@types+react@19.3.3',
      'node_modules',
      '@types',
      'react',
    ),
  ]);
  linkThirdParty('@types/react-dom', [
    join(monorepoRoot, 'node_modules', '@types', 'react-dom'),
    join(
      monorepoRoot,
      'node_modules',
      '.pnpm',
      '@types+react-dom@19.3.0_@types+react@19.3.3',
      'node_modules',
      '@types',
      'react-dom',
    ),
  ]);
}
