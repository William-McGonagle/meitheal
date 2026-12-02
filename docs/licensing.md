# Licensing

Phase **17.07**. Repository license is **MIT** (root `LICENSE` and `NOTICE`). **Owner confirmed 2026-12-01.**

There is **no hosted platform** (ADR-0004). Do not claim that a full hosted platform is open-source if only the SDK and local runner are released.

## Dependency review

Run:

```bash
node scripts/license-report.mjs
node scripts/license-report.mjs --json
```

The script walks production `dependencies` of every `packages/*`, `products/*`, and `apps/local-shell` package (including transitive production deps where resolvable) and prints SPDX/`license` fields plus whether a `LICENSE`/`NOTICE` file is present in the installed package.

### Findings (2026-12-01)

- Direct/transitive production licenses observed are permissive (MIT, Apache-2.0, ISC, BSD-*) via package.json metadata; **no GPL/AGPL** hits from the heuristic scan.
- Publishable `package.json` `license` fields are set to **MIT** (owner decision).
- Root `LICENSE` is MIT; `NOTICE` carries third-party attribution notes.

### Astryx (`@astryxdesign/*`) — redistribution caveat

| Package                              | `package.json` `license` | `LICENSE` file in installed package |
| ------------------------------------ | ------------------------ | ----------------------------------- |
| `@astryxdesign/core@0.7.17`          | `MIT`                    | **Missing**                         |
| `@astryxdesign/theme-neutral@0.7.17` | `MIT`                    | **Missing**                         |
| `@astryxdesign/cli@0.7.17`           | `MIT`                    | Present                             |

ADR-0005 records Astryx as MIT and suitable for bundling in the trusted shell, based on Meta Open Source / npm metadata. Redistribution of `core` / `theme-neutral` is **not fully verifiable from the installed package contents alone** because those tarballs omit a `LICENSE` file. Root `NOTICE` now carries an explicit Astryx attribution block (package versions + caveat) for release bundles; prefer collecting upstream copyright text into that NOTICE if upstream later ships LICENSE files.

## Scope reminder

- Local runner + SDK packages are released under MIT.
- This does **not** license a hosted/cloud platform (none exists).
