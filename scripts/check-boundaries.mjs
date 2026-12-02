#!/usr/bin/env node
// Automated package boundary checks (spec 01.02 / section 1 "Dependency direction").
//  - internal dependency direction is enforced from an explicit allow-list
//  - portable packages must not import Node built-ins or depend on SQLite/runner/provider packages
//  - no dependency cycles between workspace packages
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');

/** Layers. A package may depend only on internal packages in layers listed for it. */
const PORTABLE = [
  '@meitheal/contracts',
  '@meitheal/sdk',
  '@meitheal/policy',
  '@meitheal/schema',
  '@meitheal/query',
  '@meitheal/compatibility',
  '@meitheal/manifest',
  '@meitheal/registry',
  '@meitheal/ui',
  '@meitheal/workflows',
  '@meitheal/ui-protocol',
  '@meitheal/guest',
];
const RULES = {
  '@meitheal/contracts': { internal: [], portable: true },
  '@meitheal/sdk': { internal: ['@meitheal/contracts'], portable: true },
  '@meitheal/policy': { internal: ['@meitheal/contracts'], portable: true },
  '@meitheal/schema': { internal: ['@meitheal/contracts'], portable: true },
  '@meitheal/query': { internal: ['@meitheal/contracts'], portable: true },
  '@meitheal/compatibility': {
    internal: ['@meitheal/contracts', '@meitheal/policy', '@meitheal/query', '@meitheal/schema'],
    portable: true,
  },
  '@meitheal/manifest': {
    internal: [
      '@meitheal/contracts',
      '@meitheal/policy',
      '@meitheal/schema',
      '@meitheal/ui-protocol',
      '@meitheal/workflows',
    ],
    portable: true,
  },
  '@meitheal/registry': {
    internal: ['@meitheal/contracts', '@meitheal/manifest', '@meitheal/policy', '@meitheal/schema'],
    portable: true,
  },
  '@meitheal/ui': { internal: ['@meitheal/contracts', '@meitheal/ui-protocol'], portable: true },
  '@meitheal/workflows': { internal: ['@meitheal/contracts'], portable: true },
  '@meitheal/ui-protocol': { internal: ['@meitheal/contracts'], portable: true },
  '@meitheal/guest': { internal: [], portable: true },
  '@meitheal/core': {
    internal: ['@meitheal/contracts', '@meitheal/policy', '@meitheal/schema', '@meitheal/query'],
    portable: false,
  },
  '@meitheal/adapter-sqlite': {
    internal: [
      '@meitheal/registry',
      '@meitheal/manifest',
      '@meitheal/contracts',
      '@meitheal/core',
      '@meitheal/policy',
      '@meitheal/schema',
      '@meitheal/query',
    ],
    portable: false,
  },
  '@meitheal/adapter-local': {
    internal: ['@meitheal/contracts', '@meitheal/core', '@meitheal/adapter-sqlite'],
    portable: false,
  },
  // Not portable: may depend on runner/adapters for real-SQLite integration helpers.
  // Test doubles remain explicitly named *Fixture* / createInProcess*.
  '@meitheal/testkit': {
    internal: [
      '@meitheal/contracts',
      '@meitheal/core',
      '@meitheal/adapter-local',
      '@meitheal/adapter-sqlite',
      '@meitheal/workflows',
    ],
    portable: false,
  },
  '@meitheal/conformance': {
    internal: ['@meitheal/contracts', '@meitheal/core', '@meitheal/sdk', '@meitheal/testkit'],
    portable: false,
  },
  '@meitheal/local-runner': {
    internal: [
      '@meitheal/registry',
      '@meitheal/manifest',
      '@meitheal/compiler',
      '@meitheal/contracts',
      '@meitheal/core',
      '@meitheal/sdk',
      '@meitheal/policy',
      '@meitheal/schema',
      '@meitheal/query',
      '@meitheal/compatibility',
      '@meitheal/adapter-sqlite',
      '@meitheal/adapter-local',
      '@meitheal/ui-protocol',
      '@meitheal/ui',
      '@meitheal/guest',
      '@meitheal/workflows',
      '@meitheal/testkit',
    ],
    portable: false,
  },
  '@meitheal/compiler': {
    internal: [
      '@meitheal/contracts',
      '@meitheal/manifest',
      '@meitheal/schema',
      '@meitheal/policy',
      '@meitheal/workflows',
    ],
    portable: false,
  },
  '@meitheal/local-shell': {
    internal: ['@meitheal/contracts', '@meitheal/sdk', '@meitheal/ui-protocol', '@meitheal/guest'],
    portable: false,
  },
};

const FORBIDDEN_FOR_PORTABLE_DEPS = [
  /^better-sqlite3$/,
  /^sqlite3?$/,
  /^@libsql\//,
  /^drizzle-orm$/,
  /^pg$/,
  /^@meitheal\/(core|testkit|conformance|local-runner|local-shell|adapter-.*|compiler|typegen|ui-renderer)$/,
  /^@astryxdesign\//, // apps use @meitheal/ui, never the trusted host's design system
  /^@stylexjs\//,
  /^@aws-sdk\//,
  /^@cloudflare\//,
  /^@google-cloud\//,
  /^@azure\//,
];

const NODE_BUILTINS = new Set(
  (await import('node:module')).builtinModules.filter((m) => !m.startsWith('_')),
);

const errors = [];
const fail = (msg) => errors.push(msg);

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.turbo') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else yield full;
  }
}

function workspacePackages() {
  const dirs = [];
  for (const group of ['packages', 'products', 'apps', 'tests']) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const d of readdirSync(base)) {
      const pj = join(base, d, 'package.json');
      if (existsSync(pj)) dirs.push(join(base, d));
    }
  }
  return dirs.map((dir) => ({
    dir,
    pkg: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')),
  }));
}

const packages = workspacePackages();
const names = new Set(packages.map((p) => p.pkg.name));
const graph = new Map();

for (const { dir, pkg } of packages) {
  const where = relative(root, dir);
  const rule = RULES[pkg.name];
  if (!rule) {
    fail(`${where}: package ${pkg.name} has no boundary rule in scripts/check-boundaries.mjs`);
    continue;
  }
  // Only runtime-relevant dependency fields count as edges (devDependencies are test tooling).
  const runtimeDeps = Object.keys({
    ...pkg.dependencies,
    ...pkg.peerDependencies,
    ...pkg.optionalDependencies,
  });
  const internal = runtimeDeps.filter((d) => names.has(d));
  graph.set(pkg.name, internal);
  for (const dep of internal) {
    if (!rule.internal.includes(dep)) fail(`${where}: ${pkg.name} must not depend on ${dep}`);
  }
  if (rule.portable) {
    for (const dep of runtimeDeps) {
      if (FORBIDDEN_FOR_PORTABLE_DEPS.some((re) => re.test(dep))) {
        fail(`${where}: portable package ${pkg.name} must not depend on ${dep}`);
      }
    }
    const allDevInternal = Object.keys(pkg.devDependencies ?? {}).filter((d) => names.has(d));
    for (const dep of allDevInternal) {
      if (!PORTABLE.includes(dep))
        fail(`${where}: portable package ${pkg.name} must not even devDepend on ${dep}`);
    }
    const srcDir = join(dir, 'src');
    if (existsSync(srcDir)) {
      for (const file of walk(srcDir)) {
        if (!/\.(ts|tsx|js|mjs)$/.test(file)) continue;
        const text = readFileSync(file, 'utf8');
        const re = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;
        for (const m of text.matchAll(re)) {
          const spec = m[1];
          const bare = spec.startsWith('node:') ? spec.slice(5) : spec;
          if (spec.startsWith('node:') || NODE_BUILTINS.has(bare.split('/')[0])) {
            fail(`${relative(root, file)}: portable package imports Node built-in "${spec}"`);
          }
          if (FORBIDDEN_FOR_PORTABLE_DEPS.some((r) => r.test(spec))) {
            fail(`${relative(root, file)}: portable package imports forbidden module "${spec}"`);
          }
          if (
            spec.startsWith('.') === false &&
            spec.startsWith('@meitheal/') &&
            !PORTABLE.includes(spec)
          ) {
            fail(`${relative(root, file)}: portable package imports non-portable "${spec}"`);
          }
        }
      }
    }
  }
}

// Cycle detection.
const state = new Map();
function visit(node, trail) {
  if (state.get(node) === 'done') return;
  if (state.get(node) === 'active') {
    fail(`dependency cycle: ${[...trail, node].join(' -> ')}`);
    return;
  }
  state.set(node, 'active');
  for (const next of graph.get(node) ?? []) visit(next, [...trail, node]);
  state.set(node, 'done');
}
for (const name of graph.keys()) visit(name, []);

if (errors.length > 0) {
  console.error(`Boundary check FAILED (${errors.length}):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`Boundary check passed for ${packages.length} packages.`);
