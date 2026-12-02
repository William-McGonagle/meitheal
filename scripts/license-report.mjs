#!/usr/bin/env node
/**
 * Phase 17.07 — list every production dependency license (workspace + transitive),
 * including @astryxdesign/* redistribution metadata from installed packages.
 *
 * Usage: node scripts/license-report.mjs [--json]
 */
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const asJson = process.argv.includes('--json');

/** Publishable / product package roots whose production deps we care about. */
const PACKAGE_DIRS = [
  ...readdirSync(join(root, 'packages')).map((n) => join(root, 'packages', n)),
  ...readdirSync(join(root, 'products')).map((n) => join(root, 'products', n)),
  join(root, 'apps', 'local-shell'),
];

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function packageRootFromEntry(entryPath) {
  let dir = dirname(entryPath);
  while (dir !== '/' && !existsSync(join(dir, 'package.json'))) {
    dir = dirname(dir);
  }
  return dir;
}

function licenseFiles(pkgDir) {
  try {
    return readdirSync(pkgDir).filter((f) => /^(license|licence|copying|notice)(\b|\.)/i.test(f));
  } catch {
    return [];
  }
}

function collectFrom(pkgJsonPath, seen, rows) {
  const pkg = readJson(pkgJsonPath);
  const deps = { ...(pkg.dependencies ?? {}) };
  // Shell ships Astryx at runtime; include it even though local-shell is private.
  const req = createRequire(pkgJsonPath);
  for (const [name, range] of Object.entries(deps)) {
    if (name.startsWith('@meitheal/')) continue;
    const key = name;
    if (seen.has(key)) continue;
    seen.add(key);
    let resolvedDir;
    let meta;
    try {
      // Prefer package.json when exports allow; fall back to main entry.
      let entry;
      try {
        entry = req.resolve(`${name}/package.json`);
        resolvedDir = dirname(entry);
        meta = readJson(entry);
      } catch {
        entry = req.resolve(name);
        resolvedDir = packageRootFromEntry(entry);
        meta = readJson(join(resolvedDir, 'package.json'));
      }
      resolvedDir = realpathSync(resolvedDir);
    } catch (error) {
      rows.push({
        name,
        version: String(range),
        license: null,
        licenseFile: false,
        licenseFiles: [],
        error: error instanceof Error ? error.message : String(error),
        requiredBy: relative(root, dirname(pkgJsonPath)),
      });
      continue;
    }
    const files = licenseFiles(resolvedDir);
    rows.push({
      name: meta.name ?? name,
      version: meta.version ?? String(range),
      license: meta.license ?? meta.licenses ?? null,
      licenseFile: files.length > 0,
      licenseFiles: files,
      path: relative(root, resolvedDir),
      requiredBy: relative(root, dirname(pkgJsonPath)),
    });
    // Recurse into production deps of this package (one level of package.json deps).
    const nested = join(resolvedDir, 'package.json');
    if (existsSync(nested)) {
      const nestedPkg = readJson(nested);
      for (const depName of Object.keys(nestedPkg.dependencies ?? {})) {
        if (depName.startsWith('@meitheal/') || seen.has(depName)) continue;
        // Resolve nested from the nested package's require context.
        try {
          const nestedReq = createRequire(nested);
          let nestedEntry;
          try {
            nestedEntry = nestedReq.resolve(`${depName}/package.json`);
          } catch {
            nestedEntry = nestedReq.resolve(depName);
          }
          const nestedDir = realpathSync(packageRootFromEntry(nestedEntry));
          const nestedMeta = readJson(join(nestedDir, 'package.json'));
          seen.add(depName);
          const nestedFiles = licenseFiles(nestedDir);
          rows.push({
            name: nestedMeta.name ?? depName,
            version: nestedMeta.version ?? '?',
            license: nestedMeta.license ?? nestedMeta.licenses ?? null,
            licenseFile: nestedFiles.length > 0,
            licenseFiles: nestedFiles,
            path: relative(root, nestedDir),
            requiredBy: relative(root, resolvedDir),
          });
        } catch {
          /* optional / unmet peer — skip */
        }
      }
    }
  }
}

const seen = new Set();
const rows = [];
for (const dir of PACKAGE_DIRS) {
  const pj = join(dir, 'package.json');
  if (!existsSync(pj)) continue;
  collectFrom(pj, seen, rows);
}

rows.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

const astryx = rows.filter((r) => r.name.startsWith('@astryxdesign/'));
const incompatible = rows.filter((r) => {
  if (!r.license) return false;
  const lic = String(r.license).toUpperCase();
  // MIT project cannot absorb strong copyleft into MIT-licensed packages without care.
  return /\bGPL\b/.test(lic) && !/LGPL/.test(lic) && !/AGPL/.test(lic)
    ? true
    : /\bAGPL\b/.test(lic);
});

const report = {
  generatedAt: new Date().toISOString(),
  dependencyCount: rows.length,
  astryx,
  incompatible,
  dependencies: rows,
};

if (asJson) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  process.stdout.write(`# License report (${rows.length} production deps)\n\n`);
  for (const r of rows) {
    const lic = r.license ?? 'UNKNOWN';
    const file = r.licenseFile
      ? `license-file=[${r.licenseFiles.join(',')}]`
      : 'license-file=MISSING';
    process.stdout.write(
      `- ${r.name}@${r.version}: ${lic}; ${file}; via ${r.requiredBy}${r.error ? ` ERR ${r.error}` : ''}\n`,
    );
  }
  process.stdout.write('\n## @astryxdesign/*\n');
  if (astryx.length === 0) process.stdout.write('(none resolved)\n');
  for (const r of astryx) {
    process.stdout.write(
      `- ${r.name}@${r.version}: package.json license=${JSON.stringify(r.license)}; LICENSE file present=${r.licenseFile}\n`,
    );
  }
  process.stdout.write('\n## Potentially incompatible with MIT redistribution\n');
  if (incompatible.length === 0)
    process.stdout.write('(none detected by SPDX string heuristics)\n');
  for (const r of incompatible) {
    process.stdout.write(`- ${r.name}@${r.version}: ${r.license}\n`);
  }
}

process.exit(incompatible.length > 0 ? 1 : 0);
