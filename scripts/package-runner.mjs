#!/usr/bin/env node
// Phase 17.06: build a downloadable, platform-specific `platform` runner bundle from the monorepo build.
//
// Usage: node scripts/package-runner.mjs [--out <dir>] [--no-tar] [--verify]
//
// Prerequisites: `pnpm install && pnpm build` (runner `dist/` and `apps/local-shell/dist/` must exist).
//
// Layout produced (and tarred as platform-<version>-<platform>-<arch>.tar.gz with a SHA256SUMS file):
//   bin/platform                 POSIX launcher: exec node dist/bin.js "$@"
//   dist/ templates/ src/        runner build (from `pnpm deploy --prod`)
//   shell/                       built local shell, found by the runner at ../shell relative to dist/
//   node_modules/                production dependencies, including the platform-specific esbuild binary
//   LICENSE NOTICE THIRD_PARTY_LICENSES.json  redistribution notices
//   bundle.json                  machine-readable manifest (versions, target, required Node)
//
// Honest scope: the bundle still needs a system Node matching `engines` (>=24.16.0 <25); it does NOT embed a
// Node runtime and is NOT a signed/notarized installer. The bundle is only valid for the platform/arch it was
// built on because production dependencies include native binaries (esbuild). Nothing here publishes anything.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const outDir = resolve(opt('--out') ?? join(root, '.platform-build', 'release'));
const noTar = args.includes('--no-tar');
const verify = args.includes('--verify');

const run = (cmd, cmdArgs, cwd = root) =>
  execFileSync(cmd, cmdArgs, { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });

if (process.platform === 'win32') {
  console.error(
    'package-runner: Windows bundling is not implemented or verified (docs/platform-support.md). Use a POSIX host.',
  );
  process.exit(1);
}

const runnerDir = join(root, 'products', 'local-runner');
const shellDist = join(root, 'apps', 'local-shell', 'dist');
for (const [label, file] of [
  ['runner build (pnpm build)', join(runnerDir, 'dist', 'bin.js')],
  ['runner exec-host', join(runnerDir, 'dist', 'exec', 'exec-host.mjs')],
  ['shell build (pnpm build)', join(shellDist, 'index.html')],
]) {
  if (!existsSync(file)) {
    console.error(`package-runner: missing ${label}: ${file}`);
    process.exit(1);
  }
}

const runnerPkg = JSON.parse(readFileSync(join(runnerDir, 'package.json'), 'utf8'));
const sdkPkg = JSON.parse(readFileSync(join(root, 'packages', 'sdk', 'package.json'), 'utf8'));
const name = `meitheal-${runnerPkg.version}-${process.platform}-${process.arch}`;
const stage = join(outDir, name);
rmSync(stage, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// 1. Production closure with workspace packages copied in (not symlinked to the repo).
run('pnpm', ['--filter', runnerPkg.name, 'deploy', '--prod', stage]);

// 2. Shell assets next to dist/ (resolveShellDir looks at ../shell relative to dist/).
cpSync(shellDist, join(stage, 'shell'), { recursive: true });

// 3. Launchers that follow symlinks so `ln -s .../bin/meitheal /usr/local/bin/meitheal` works.
mkdirSync(join(stage, 'bin'), { recursive: true });
const launcher = `#!/bin/sh
# Resolve symlinks so this works when linked onto PATH.
self="$0"
while [ -h "$self" ]; do
  dir="$(cd "$(dirname "$self")" && pwd -P)"
  self="$(readlink "$self")"
  case "$self" in /*) ;; *) self="$dir/$self" ;; esac
done
here="$(cd "$(dirname "$self")/.." && pwd -P)"
exec node "$here/dist/bin.js" "$@"
`;
writeFileSync(join(stage, 'bin', 'meitheal'), launcher);
chmodSync(join(stage, 'bin', 'meitheal'), 0o755);
writeFileSync(join(stage, 'bin', 'platform'), launcher); // legacy alias
chmodSync(join(stage, 'bin', 'platform'), 0o755);

// 4. Notices.
cpSync(join(root, 'LICENSE'), join(stage, 'LICENSE'));
cpSync(join(root, 'NOTICE'), join(stage, 'NOTICE'));
// license-report exits 1 when a heuristic incompatibility is found; let that fail packaging.
const licenseJson = run('node', [join(root, 'scripts', 'license-report.mjs'), '--json']);
writeFileSync(join(stage, 'THIRD_PARTY_LICENSES.json'), licenseJson);
const licenseReport = JSON.parse(licenseJson);
const noticeLines = [
  'THIRD-PARTY NOTICES',
  '===================',
  '',
  'This bundle includes third-party packages. SPDX/license metadata below comes from',
  'installed package.json fields (scripts/license-report.mjs). Some upstream tarballs',
  'omit a LICENSE file even when package.json declares MIT — see docs/licensing.md.',
  '',
];
const deps = Array.isArray(licenseReport.dependencies) ? licenseReport.dependencies : [];
for (const row of deps) {
  const name = row.name ?? 'unknown';
  const version = row.version ?? '?';
  const license = row.license ?? 'UNKNOWN';
  const hasFile = row.licenseFile === true ? 'yes' : 'no';
  noticeLines.push(`- ${name}@${version}: ${license} (LICENSE file in package: ${hasFile})`);
}
if (deps.length === 0) {
  noticeLines.push('(no production dependencies resolved by license-report)');
}
noticeLines.push('');
writeFileSync(join(stage, 'THIRD_PARTY_NOTICES'), noticeLines.join('\n'));
cpSync(join(root, 'docs', 'upgrade.md'), join(stage, 'UPGRADE.md'));
cpSync(join(root, 'docs', 'platform-support.md'), join(stage, 'PLATFORM_SUPPORT.md'));

// 5. Manifest.
const manifest = {
  name: 'platform',
  version: runnerPkg.version,
  sdkVersion: sdkPkg.version,
  target: { platform: process.platform, arch: process.arch },
  builtWith: { node: process.versions.node },
  requires: { node: runnerPkg.engines.node },
  license: runnerPkg.license,
  licenseStatus: 'MIT (owner confirmed 2026-12-01; docs/licensing.md)',
};
writeFileSync(join(stage, 'bundle.json'), JSON.stringify(manifest, null, 2) + '\n');

// 6. Sanity: the staged bundle must run from where it is.
const smokeOut = run(process.execPath, [join(stage, 'dist', 'bin.js'), 'version', '--json']);
if (!JSON.parse(smokeOut).ok) throw new Error('staged bundle failed `platform version`');

let tarball;
if (!noTar) {
  tarball = join(outDir, `${name}.tar.gz`);
  rmSync(tarball, { force: true });
  run('tar', ['-czf', tarball, '-C', outDir, name]);
  const sha = createHash('sha256').update(readFileSync(tarball)).digest('hex');
  // Same format as `shasum -a 256` so `shasum -a 256 -c SHA256SUMS` works.
  writeFileSync(join(outDir, 'SHA256SUMS'), `${sha}  ${name}.tar.gz\n`);
  console.log(`tarball:  ${tarball}`);
  console.log(`sha256:   ${sha}`);
}
console.log(`stage:    ${stage} (${readdirSync(stage).join(', ')})`);

// 7. Optional: prove the *tarball* (not the staged dir) works from a different location, offline-guarded.
if (verify) {
  if (!tarball) throw new Error('--verify requires a tarball (omit --no-tar)');
  const probe = mkdtempSync(join(tmpdir(), 'platform-bundle-verify-'));
  try {
    run('tar', ['-xzf', tarball, '-C', probe]);
    const bin = join(probe, name, 'dist', 'bin.js');
    console.log(
      run(process.execPath, [
        join(root, 'scripts', 'smoke-packaged.mjs'),
        '--bin',
        bin,
        '--require-shell',
        '--offline-guard',
      ]),
    );
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}
