#!/usr/bin/env node
// Phase 17.09: offline-after-install smoke.
//
// Builds (or reuses) the platform-specific runner bundle, extracts it outside the monorepo,
// then runs scripts/smoke-packaged.mjs with --require-shell --offline-guard against the
// extracted binary. Network is not OS-isolated; the guard is a best-effort tripwire that
// rejects non-loopback connect/DNS from platform processes (see smoke-packaged.mjs).
//
// Usage: node scripts/smoke-offline.mjs [--skip-build] [--out <report.json>]
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const args = process.argv.slice(2);
const skipBuild = args.includes('--skip-build');
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : undefined;

const releaseDir = join(root, '.platform-build', 'release');
const run = (cmd, cmdArgs, opts = {}) =>
  execFileSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit', ...opts });

if (process.platform === 'win32') {
  console.error(
    'smoke-offline: Windows bundling is not implemented (docs/platform-support.md). Skipping with exit 0 would hide the gap — fail instead.',
  );
  process.exit(1);
}

if (!skipBuild) {
  console.log('smoke-offline: building runner bundle…');
  run(process.execPath, [join(root, 'scripts', 'build-bundle.mjs')]);
}

const tarballs = existsSync(releaseDir)
  ? readdirSync(releaseDir).filter(
      (f) => f.endsWith('.tar.gz') && (f.startsWith('meitheal-') || f.startsWith('platform-')),
    )
  : [];
if (tarballs.length === 0) {
  console.error(
    `smoke-offline: no meitheal-*.tar.gz under ${releaseDir}; run without --skip-build`,
  );
  process.exit(1);
}
const tarball = join(releaseDir, tarballs.sort().at(-1));
const probe = mkdtempSync(join(tmpdir(), 'platform-smoke-offline-'));
try {
  run('tar', ['-xzf', tarball, '-C', probe], { stdio: ['ignore', 'pipe', 'inherit'] });
  const entries = readdirSync(probe);
  const stage = join(probe, entries[0]);
  const bin = join(stage, 'dist', 'bin.js');
  if (!existsSync(bin)) {
    console.error(`smoke-offline: extracted bundle missing ${bin}`);
    process.exit(1);
  }
  const smokeArgs = [
    join(root, 'scripts', 'smoke-packaged.mjs'),
    '--bin',
    bin,
    '--require-shell',
    '--offline-guard',
  ];
  if (outFile) smokeArgs.push('--out', outFile);
  console.log(`smoke-offline: extracted ${tarball} → ${stage}`);
  const result = spawnSync(process.execPath, smokeArgs, { cwd: root, stdio: 'inherit' });
  process.exit(result.status ?? 1);
} finally {
  rmSync(probe, { recursive: true, force: true });
}
