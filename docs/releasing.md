# Releasing and packaging

Phases **17.05** (SDK family) and **17.06** (runner CLI). **Nothing has been published** to npm or anywhere
else: there is no remote and no registry account. The project license is **MIT** (owner confirmed;
`docs/licensing.md`). This page describes how releases are _prepared_ and verified locally so a future
publish is mechanical.

## What is released, and how

| Artifact                                                                                                                         | Distribution                         | Why                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| SDK family (default): `contracts`, `sdk`, `manifest`, `schema`, `policy`, `workflows`, `guest` (`@meitheal/guest` + `/react`)    | npm-style tarballs (registry-ready)  | App scaffolds depend on these; portable (no Node built-ins/SQLite), exact pins. Default UI is React guests.                                |
| SDK family (optional): `ui-protocol`, `ui`                                                                                       | npm-style tarballs (still packed)    | **Opt-in protocol UI** for shell / serializable trees — not required for React guests; scaffolds omit them. Packages remain.               |
| `@meitheal/local-runner` (`meitheal` CLI; `platform` alias) + internal packages (`core`, `adapter-*`, `compiler`, `registry`, …) | Platform-specific **bundle** tarball | The runner depends on internal packages that are intentionally not published independently; the bundle carries them with the shell assets. |
| `@meitheal/local-shell`                                                                                                          | Inside the bundle only               | Private app; built shell is copied to `shell/`.                                                                                            |

The runner pins what it accepts: `meitheal version --json` prints `sdk`, `protocol` and `acceptedSdkRange`
(`ACCEPTED_SDK_RANGE` in `products/local-runner/src/runtime-info.ts`). The handshake rejects out-of-range SDKs
with `UNSUPPORTED_PROTOCOL`. While versions are `0.0.0` the accepted range is `^0.0.0` (which npm semantics
treat as exactly `0.0.0`); **widen it deliberately when the first real SDK version is cut**.

## SDK family: pack and verify

```bash
pnpm build
pnpm check:publishable            # also part of `pnpm gate`
pnpm package:sdk                  # keeps tarballs in .platform-build/packs
```

`scripts/check-publishable.mjs` packs **default** SDK packs and **optional** protocol UI (`ui-protocol`, `ui`)
under one family check, but labels them separately in console output (`[optional]`). Optional packs stay
publishable for opt-in / shell use; they are not part of the app scaffold’s `PLATFORM_PACKAGES`. The script
fails when, for any family package: the name is outside `@meitheal/*`; `version` is not semver; `license` is
missing; `exports["."]` lacks `types`/`default` or the targets are absent from the tarball; `types` is missing
or disagrees; `files` lacks `dist` or does not exclude `dist/.tsbuildinfo`; `sideEffects` is not `false`; any
install/postinstall hook or `bin` exists; a runtime dependency is neither another family member nor the portable
allow-list (`zod`, `semver`, `react`, `react-dom`); the tarball contains `src/`, tests, tsconfigs, build info or
`.env*`; `LICENSE` is missing; a packed `workspace:` range survives; or an intra-family dependency is not pinned
to the sibling's exact version. `--out` additionally writes `SHA256SUMS` and `packs.json` (npm-style `sha512-…`
integrity) next to the tarballs.

Independent consumption (no monorepo, no SQLite/runner packages, strict typecheck, Worker-style bundle) is
proven separately by `pnpm check:sdk-consumer` (`contracts` + `sdk`) and by
`products/local-runner/test/app-out-of-tree.test.ts` (`app create` → install packed tarballs → `types`,
`validate`, `build` outside the workspace).

## Versioning and changelogs (Changesets)

Packages version independently with [Changesets](https://github.com/changesets/changesets) (`.changeset/`;
`@meitheal/conformance` and `@meitheal/local-shell` are ignored).

1. For every user-visible change to a family package or the runner: `pnpm changeset` (pick packages, bump
   level, write the summary). Commit the generated `.changeset/*.md` with the change.
2. When cutting a release: `pnpm changeset version` — bumps versions, updates intra-workspace dependency
   versions and writes `CHANGELOG.md` per package. Review the diff.
3. Update `ACCEPTED_SDK_RANGE` and the scaffold's `PINNED_PACKAGE_VERSIONS`
   (`products/local-runner/src/app-scaffold.ts`) to the new SDK family versions in the same change.
4. `pnpm install` (refresh lockfile), then `pnpm gate`.
5. `pnpm package:sdk` and `pnpm package:runner --verify`; keep `SHA256SUMS` and `packs.json`.

Publishing to a registry is **not** done by any script here. When the owner approves (license, registry,
remote), the intended path is `.github/workflows/release.yml` (`workflow_dispatch` on a tag, environment
`npm-publish` for manual approval, then `pnpm publish … --provenance`). Default input is `DRY_RUN`. Provenance
and registry integrity cannot be claimed until that has actually run. The internal packages and the runner must
be marked `private` (or added to the changeset `ignore` list together with every package that depends on them)
before enabling a real publish; today they are not, so **do not run `changeset publish` / confirm PUBLISH**.

## Runner CLI bundle (17.06)

```bash
pnpm build
pnpm package:runner --verify   # alias: pnpm package:bundle → scripts/build-bundle.mjs
# or offline-after-extract smoke:
pnpm smoke:offline
```

`scripts/build-bundle.mjs` → `scripts/package-runner.mjs` produces, under `.platform-build/release/` (gitignored):

- `meitheal-<version>-<platform>-<arch>.tar.gz`
- `SHA256SUMS` (`shasum -a 256` format)

Bundle contents: `bin/meitheal` (POSIX launcher, follows symlinks; `bin/platform` legacy alias), `dist/` (runner build), `shell/` (built local
shell, found by the runner at `../shell` relative to `dist/`), `templates/`, a production-only `node_modules/`
(created with `pnpm deploy --prod`, workspace packages copied rather than linked), `LICENSE`, `NOTICE`,
`THIRD_PARTY_LICENSES.json` + human-readable `THIRD_PARTY_NOTICES` (from `scripts/license-report.mjs`),
`UPGRADE.md`, `PLATFORM_SUPPORT.md`, and `bundle.json` (version, SDK version, target OS/arch, required Node).

`--verify` / `smoke:offline` extract the tarball into a temporary directory **outside the repository** and run
`scripts/smoke-packaged.mjs --require-shell --offline-guard` against it, so the shell assets must come from the
bundle itself.

Honest scope:

- It needs a system Node `>=24.16.0 <25`; no Node runtime is embedded.
- It is per OS/arch (native `esbuild` binary inside). Only the host you build on is produced. Windows is refused.
- It is not signed or notarized, and no installer, auto-updater or telemetry exists. Upgrades are manual
  (`docs/upgrade.md`).
- The full reference scenario (`e2e-reference.test.ts`) still runs from the source checkout, not from the
  bundle; the bundle smoke covers init/start/health/shell/database/backup/stop/crash-recovery only.
- Third-party notices are listed in `THIRD_PARTY_LICENSES.json`. `@astryxdesign/core` and
  `@astryxdesign/theme-neutral` declare MIT but ship no `LICENSE` file in the npm tarball — collect upstream
  copyright into release NOTICE when packaging (`docs/licensing.md`).

## Installing and verifying a bundle

```bash
shasum -a 256 -c SHA256SUMS                       # integrity of the download
mkdir -p ~/.local/share && tar -xzf meitheal-<version>-<os>-<arch>.tar.gz -C ~/.local/share
ln -s ~/.local/share/meitheal-<version>-<os>-<arch>/bin/meitheal ~/.local/bin/meitheal
meitheal version --json && meitheal doctor
```

Checksums only prove the file matches what the publisher listed; they are not a signature. Obtain `SHA256SUMS`
from a channel you trust independently of the tarball.

## Upgrading

Install the new bundle next to the old one, repoint the symlink, then follow `docs/upgrade.md`
(`meitheal upgrade diagnose`, `meitheal upgrade`). The runner refuses control databases newer than it
understands; there is no downgrade.
