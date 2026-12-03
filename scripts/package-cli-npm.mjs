#!/usr/bin/env node
// Build a publishable npm CLI package named `meitheal` (unscoped) with bin `meitheal`.
//
// Usage:
//   node scripts/package-cli-npm.mjs              # stage + pack under .platform-build/npm-cli
//   node scripts/package-cli-npm.mjs --publish    # stage, pack, npm publish --access public
//
// Flattens a `pnpm deploy --prod` tree into real directories, then ships them via
// bundleDependencies so unpublished internal packages need no registry entries.
// Requires prior `pnpm build`. Never writes through pnpm symlinks into the workspace.
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const args = process.argv.slice(2);
const doPublish = args.includes('--publish');
const outDir = resolve(
  args.includes('--out')
    ? args[args.indexOf('--out') + 1]
    : join(root, '.platform-build', 'npm-cli'),
);
const stage = join(outDir, 'meitheal');

const run = (cmd, cmdArgs, cwd = root) => execFileSync(cmd, cmdArgs, { cwd, stdio: 'inherit' });

const runnerDir = join(root, 'products', 'local-runner');
const shellDist = join(root, 'apps', 'local-shell', 'dist');
const npmReadme = join(runnerDir, 'README.npm.md');
for (const [label, file] of [
  ['runner build (pnpm build)', join(runnerDir, 'dist', 'bin.js')],
  ['runner exec-host', join(runnerDir, 'dist', 'exec', 'exec-host.mjs')],
  ['shell build (pnpm build)', join(shellDist, 'index.html')],
  ['npm README', npmReadme],
]) {
  if (!existsSync(file)) {
    console.error(`package-cli-npm: missing ${label}: ${file}`);
    process.exit(1);
  }
}

const runnerPkg = JSON.parse(readFileSync(join(runnerDir, 'package.json'), 'utf8'));
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

console.log('package-cli-npm: pnpm deploy --prod →', stage);
run('pnpm', ['--filter', runnerPkg.name, 'deploy', '--prod', stage]);

cpSync(shellDist, join(stage, 'shell'), { recursive: true });
cpSync(join(root, 'LICENSE'), join(stage, 'LICENSE'));
if (existsSync(join(root, 'NOTICE'))) {
  cpSync(join(root, 'NOTICE'), join(stage, 'NOTICE'));
}
cpSync(npmReadme, join(stage, 'README.md'));
rmSync(join(stage, 'src'), { recursive: true, force: true });

const listTopLevelPackages = (nodeModulesDir) => {
  const names = [];
  if (!existsSync(nodeModulesDir)) return names;
  for (const entry of readdirSync(nodeModulesDir)) {
    if (entry.startsWith('.')) continue;
    const full = join(nodeModulesDir, entry);
    if (entry.startsWith('@')) {
      if (!lstatSync(full).isDirectory()) continue;
      for (const scoped of readdirSync(full)) names.push(`${entry}/${scoped}`);
    } else {
      names.push(entry);
    }
  }
  return names;
};

const copyPackage = (src, dest) => {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true, dereference: true });
};

const nm = join(stage, 'node_modules');
const pnpmDir = join(nm, '.pnpm');

// Flatten every package instance from the pnpm virtual store into top-level
// node_modules as real directories (covers transitive deps like semver).
if (existsSync(pnpmDir)) {
  for (const entry of readdirSync(pnpmDir)) {
    const storeNm = join(pnpmDir, entry, 'node_modules');
    if (!existsSync(storeNm)) continue;
    for (const name of listTopLevelPackages(storeNm)) {
      const src = join(storeNm, ...name.split('/'));
      const dest = join(nm, ...name.split('/'));
      if (!existsSync(src)) continue;
      // Prefer an existing top-level real copy; otherwise materialize from store.
      if (existsSync(dest) && !lstatSync(dest).isSymbolicLink()) continue;
      try {
        const real = realpathSync(src);
        copyPackage(real, dest);
      } catch {
        copyPackage(src, dest);
      }
    }
  }
}

// Also materialize any remaining top-level symlinks (direct deps).
for (const name of listTopLevelPackages(nm)) {
  const depDir = join(nm, ...name.split('/'));
  if (!existsSync(depDir)) continue;
  if (!lstatSync(depDir).isSymbolicLink()) continue;
  const real = realpathSync(depDir);
  const tmp = `${depDir}.__materialized__`;
  rmSync(tmp, { recursive: true, force: true });
  cpSync(real, tmp, { recursive: true, dereference: true });
  rmSync(depDir, { recursive: true, force: true });
  mkdirSync(dirname(depDir), { recursive: true });
  renameSync(tmp, depDir);
}

rmSync(pnpmDir, { recursive: true, force: true });
rmSync(join(nm, '.bin'), { recursive: true, force: true });
rmSync(join(nm, '.modules.yaml'), { force: true });

const topLevel = listTopLevelPackages(nm);
const dependencies = {};
const bundleDependencies = [];

for (const name of topLevel) {
  const depDir = join(nm, ...name.split('/'));
  const depPkgPath = join(depDir, 'package.json');
  if (!existsSync(depPkgPath)) continue;

  // Nested node_modules inside flattened packages are redundant and often stale.
  rmSync(join(depDir, 'node_modules'), { recursive: true, force: true });

  const depPkg = JSON.parse(readFileSync(depPkgPath, 'utf8'));
  dependencies[name] = depPkg.version ?? '0.0.0';
  bundleDependencies.push(name);

  let changed = false;
  if (depPkg.dependencies) {
    for (const [dep, range] of Object.entries(depPkg.dependencies)) {
      if (typeof range === 'string' && range.startsWith('workspace:')) {
        const nestedPath = join(nm, ...dep.split('/'), 'package.json');
        if (!existsSync(nestedPath)) {
          console.error(`package-cli-npm: ${name} depends on missing ${dep}`);
          process.exit(1);
        }
        depPkg.dependencies[dep] = JSON.parse(readFileSync(nestedPath, 'utf8')).version;
        changed = true;
      }
    }
  }
  if (depPkg.private) {
    delete depPkg.private;
    changed = true;
  }
  if (changed) {
    writeFileSync(depPkgPath, JSON.stringify(depPkg, null, 2) + '\n');
  }
}

// Root-level bin shims — npm publish rejects some nested bin paths as invalid.
mkdirSync(join(stage, 'bin'), { recursive: true });
const binShim = `#!/usr/bin/env node
import '../dist/bin.js';
`;
writeFileSync(join(stage, 'bin', 'meitheal.js'), binShim);
writeFileSync(join(stage, 'bin', 'platform.js'), binShim);
chmodSync(join(stage, 'bin', 'meitheal.js'), 0o755);
chmodSync(join(stage, 'bin', 'platform.js'), 0o755);

const publishPkg = {
  name: 'meitheal',
  version: '0.0.2',
  description: 'Meitheal local workspace CLI — type `meitheal` after `npm i -g meitheal`.',
  license: 'MIT',
  type: 'module',
  bin: {
    meitheal: 'bin/meitheal.js',
    platform: 'bin/platform.js',
  },
  engines: runnerPkg.engines,
  files: ['bin', 'dist', 'shell', 'templates', 'LICENSE', 'NOTICE', 'README.md'],
  dependencies,
  bundleDependencies,
  repository: {
    type: 'git',
    url: 'git+https://github.com/William-McGonagle/meitheal.git',
  },
  homepage: 'https://github.com/William-McGonagle/meitheal#readme',
  bugs: {
    url: 'https://github.com/William-McGonagle/meitheal/issues',
  },
  keywords: ['meitheal', 'local', 'sqlite', 'sdk', 'cli'],
};

writeFileSync(join(stage, 'package.json'), JSON.stringify(publishPkg, null, 2) + '\n');
writeFileSync(
  join(stage, '.npmignore'),
  ['**/*.map', '**/*.tsbuildinfo', '**/src/**', '**/*.test.*', '**/test/**', ''].join('\n'),
);
chmodSync(join(stage, 'dist', 'bin.js'), 0o755);

console.log('package-cli-npm: smoke `meitheal version --json`');
const versionOut = execFileSync(
  process.execPath,
  [join(stage, 'dist', 'bin.js'), 'version', '--json'],
  {
    encoding: 'utf8',
  },
);
const versionJson = JSON.parse(versionOut);
if (!versionJson.ok) {
  console.error('package-cli-npm: version smoke failed', versionOut);
  process.exit(1);
}
if (!existsSync(join(stage, 'shell', 'index.html'))) {
  console.error('package-cli-npm: shell/index.html missing from stage');
  process.exit(1);
}
if (!existsSync(join(stage, 'README.md'))) {
  console.error('package-cli-npm: README.md missing from stage');
  process.exit(1);
}

console.log('package-cli-npm: npm pack');
run('npm', ['pack', '--pack-destination', outDir], stage);

const tarball = join(outDir, `meitheal-${publishPkg.version}.tgz`);
if (!existsSync(tarball)) {
  console.error(`package-cli-npm: expected tarball missing: ${tarball}`);
  process.exit(1);
}
console.log(`package-cli-npm: packed ${tarball}`);
console.log(`package-cli-npm: bundled ${bundleDependencies.length} packages`);

if (doPublish) {
  console.log('package-cli-npm: npm publish --access public');
  run('npm', ['publish', '--access', 'public'], stage);
  console.log('package-cli-npm: published meitheal@' + publishPkg.version);
  console.log('Install: npm i -g meitheal');
} else {
  console.log('package-cli-npm: dry stage ready; pass --publish to upload');
}
