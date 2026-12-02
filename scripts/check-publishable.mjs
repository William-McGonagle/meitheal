#!/usr/bin/env node
// Phase 17.05: verify the SDK package family is publishable WITHOUT publishing anything.
//
// Usage: node scripts/check-publishable.mjs [--out <dir>]
//
// Packs default app SDK packs plus optional protocol UI (`ui-protocol`, `ui`) — still family members,
// labeled `[optional]` in output (not scaffold deps; React guests are the app default).
// For each package this checks package.json metadata, packs with `pnpm pack`, and inspects the
// resulting tarball: export/types targets exist, no sources/tests/build-info leak, no `workspace:` ranges
// survive, intra-family dependencies are pinned to the sibling's exact version, and runtime dependencies are
// limited to the family plus a small allow-list. With --out the tarballs are kept together with
// `SHA256SUMS` and `packs.json` (npm-style sha512 integrity) as the pre-publish artifact set.
//
// It also reports (informationally) why the runner and internal packages are NOT published to a registry:
// they depend on unpublished internal packages and ship as a bundle instead (scripts/package-runner.mjs).
// Requires a prior `pnpm build`. Nothing is uploaded; no registry or credentials are used.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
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
const outIdx = args.indexOf('--out');
const outDir = outIdx >= 0 ? resolve(args[outIdx + 1]) : undefined;

/**
 * Default SDK packs an app scaffold depends on (mirrors PLATFORM_PACKAGES in
 * products/local-runner/src/apps/app-scaffold.ts). React guests via `@meitheal/guest`.
 */
const SDK_FAMILY_DEFAULT = [
  'contracts',
  'sdk',
  'manifest',
  'schema',
  'policy',
  'workflows',
  'guest',
];
/**
 * Optional protocol UI packs — still publishable / portable SDK-family members, but NOT
 * the app authoring default. Shell control-plane and opt-in apps may use them; scaffolds omit them.
 * Quarantine: keep packing, label clearly, do not delete.
 */
const SDK_FAMILY_OPTIONAL = ['ui-protocol', 'ui'];
const SDK_FAMILY = [...SDK_FAMILY_DEFAULT, ...SDK_FAMILY_OPTIONAL];
const OPTIONAL_DIRS = new Set(SDK_FAMILY_OPTIONAL);
/** Third-party runtime dependencies the portable SDK family may use. */
const THIRD_PARTY_ALLOWED = new Set(['zod', 'semver', 'react', 'react-dom']);
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const errors = [];
const fail = (pkg, msg) => errors.push(`${pkg}: ${msg}`);

const pkgs = SDK_FAMILY.map((dir) => {
  const path = join(root, 'packages', dir);
  return {
    dir,
    path,
    json: readJson(join(path, 'package.json')),
    optional: OPTIONAL_DIRS.has(dir),
  };
});
const familyNames = new Map(pkgs.map((p) => [p.json.name, p.json.version]));

const work = mkdtempSync(join(tmpdir(), 'platform-publishable-'));
const rows = [];
try {
  for (const { path, json, optional } of pkgs) {
    const n = json.name;
    // --- static metadata ---
    if (!/^@meitheal\//.test(n)) fail(n, 'name must be in the @meitheal scope');
    if (!SEMVER.test(json.version)) fail(n, `version "${json.version}" is not semver`);
    if (json.private) fail(n, 'SDK family package must not be private');
    if (!json.license || /unlicensed/i.test(json.license)) fail(n, 'license field missing');
    if (json.type !== 'module') fail(n, 'type must be "module"');
    if (json.sideEffects !== false) fail(n, 'sideEffects must be false (tree-shakeable, portable)');
    const entry = json.exports?.['.'];
    if (!entry?.types || !entry?.default) fail(n, 'exports["."] needs both "types" and "default"');
    if (json.types && json.types !== entry?.types) fail(n, '"types" disagrees with exports types');
    if (!json.types) fail(n, 'top-level "types" is required for tools that ignore "exports"');
    if (!Array.isArray(json.files) || !json.files.includes('dist'))
      fail(n, '"files" must include dist');
    if (!json.files?.includes('!dist/.tsbuildinfo'))
      fail(n, '"files" must exclude build info ("!dist/.tsbuildinfo")');
    if (json.bin) fail(n, 'SDK family packages must not ship executables');
    for (const hook of ['preinstall', 'install', 'postinstall'])
      if (json.scripts?.[hook]) fail(n, `lifecycle script "${hook}" is not allowed`);
    for (const dep of Object.keys(json.dependencies ?? {})) {
      if (dep.startsWith('@meitheal/')) {
        if (!familyNames.has(dep)) fail(n, `depends on non-family package ${dep}`);
      } else if (!THIRD_PARTY_ALLOWED.has(dep)) {
        fail(n, `third-party dependency "${dep}" is not in the portable allow-list`);
      }
    }
    if (json.peerDependencies && Object.keys(json.peerDependencies).length)
      fail(n, 'peerDependencies are not expected for the SDK family');

    // --- pack and inspect ---
    const targets = [entry?.types, entry?.default].filter(Boolean);
    for (const t of targets)
      if (!existsSync(join(path, t))) fail(n, `export target ${t} is missing (run pnpm build)`);

    const packDir = join(work, json.name.replace('/', '-'));
    mkdirSync(packDir, { recursive: true });
    execFileSync('pnpm', ['pack', '--pack-destination', packDir], {
      cwd: path,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const tgz = join(packDir, readdirSync(packDir)[0]);
    const list = execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map((f) => f.replace(/^package\//, ''));
    for (const t of targets)
      if (!list.includes(t.replace(/^\.\//, ''))) fail(n, `tarball lacks export target ${t}`);
    for (const required of ['package.json', 'LICENSE'])
      if (!list.includes(required)) fail(n, `tarball lacks ${required}`);
    const leaked = list.filter(
      (f) =>
        /^(src|test|tests)\//.test(f) ||
        /tsbuildinfo$/.test(f) ||
        /(^|\/)tsconfig/.test(f) ||
        /(^|\/)\.env/.test(f) ||
        /\.(test|spec)\.[cm]?[jt]s$/.test(f),
    );
    if (leaked.length) fail(n, `tarball contains files that must not ship: ${leaked.join(', ')}`);

    const packed = JSON.parse(
      execFileSync('tar', ['-xzOf', tgz, 'package/package.json'], { encoding: 'utf8' }),
    );
    for (const [dep, range] of Object.entries(packed.dependencies ?? {})) {
      if (String(range).startsWith('workspace:')) fail(n, `packed ${dep} still "${range}"`);
      if (familyNames.has(dep) && range !== familyNames.get(dep))
        fail(n, `packed ${dep} range "${range}" != sibling version ${familyNames.get(dep)}`);
    }
    for (const [dep, range] of Object.entries(packed.devDependencies ?? {}))
      if (String(range).startsWith('workspace:'))
        fail(n, `packed devDependency ${dep} is "${range}"`);

    const bytes = readFileSync(tgz);
    rows.push({
      name: n,
      version: json.version,
      optional,
      file: tgz.split('/').pop(),
      files: list.length,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      path: tgz,
    });
  }

  // --- informational: why the runner/internal packages are not registry-published ---
  const internal = readdirSync(join(root, 'packages'))
    .filter((d) => !SDK_FAMILY.includes(d))
    .map((d) => readJson(join(root, 'packages', d, 'package.json')));
  const runner = readJson(join(root, 'products', 'local-runner', 'package.json'));
  const unpublished = Object.keys(runner.dependencies ?? {}).filter(
    (d) => d.startsWith('@meitheal/') && !familyNames.has(d),
  );

  if (errors.length) {
    console.error(`Publishability check FAILED (${errors.length}):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    for (const r of rows) writeFileSync(join(outDir, r.file), readFileSync(r.path));
    writeFileSync(
      join(outDir, 'SHA256SUMS'),
      rows.map((r) => `${r.sha256}  ${r.file}`).join('\n') + '\n',
    );
    writeFileSync(
      join(outDir, 'packs.json'),
      JSON.stringify(
        rows.map(({ path: _p, ...r }) => r),
        null,
        2,
      ) + '\n',
    );
  }
  const defaultRows = rows.filter((r) => !r.optional);
  const optionalRows = rows.filter((r) => r.optional);
  console.log(
    `Publishability check passed for ${rows.length} SDK-family packages ` +
      `(${defaultRows.length} default + ${optionalRows.length} optional protocol UI; packed, not published):`,
  );
  console.log('  Default app SDK packs (scaffold / React guests):');
  for (const r of defaultRows)
    console.log(
      `    ${r.name}@${r.version}  ${r.files} files  ${(r.bytes / 1024).toFixed(1)} KiB  ${r.file}`,
    );
  console.log(
    '  Optional protocol UI (opt-in / shell control-plane — NOT required for React guests):',
  );
  for (const r of optionalRows)
    console.log(
      `    [optional] ${r.name}@${r.version}  ${r.files} files  ${(r.bytes / 1024).toFixed(1)} KiB  ${r.file}`,
    );
  if (outDir) console.log(`Tarballs + SHA256SUMS + packs.json written to ${outDir}`);
  console.log(
    `Not registry-published (ship via bundle): ${runner.name} depends on ${unpublished.length} internal ` +
      `packages that are not part of the SDK family (${internal.map((p) => p.name.replace('@meitheal/', '')).join(', ')}); ` +
      'see release workflow / changesets config.',
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
