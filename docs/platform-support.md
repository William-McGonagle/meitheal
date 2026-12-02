# Platform support

Phase **17.01**. Source of truth for which OS/architecture combinations have been **actually
verified** on a real host. A cell is verified only when the evidence command was executed there and
passed. Everything else is **UNVERIFIED** — it may work; no claim is made.

Runtime requirement for every row: Node `>=24.16.0 <25` (built-in `node:sqlite`, ADR-0002). There is
**no** native SQLite addon to package or rebuild. `meitheal doctor` reports the same facts and keeps
`os-arch: warn … not yet verified` until a row below is verified for the current host.

`docs/os-matrix.md` is retained as a short pointer to this document.

## Matrix

| OS / arch                        | Status          | Node    | SQLite (`node:sqlite`) | Evidence                                                                                                                                                         |
| -------------------------------- | --------------- | ------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS 15.x (Darwin 24.x) x64     | **Verified**    | 24.16.0 | 3.53.0                 | Real host: `pnpm smoke:packaged --require-shell --offline-guard`, `pnpm package:runner --verify` / `node scripts/smoke-offline.mjs`, real-process Vitest suites. |
| macOS arm64 (Apple Silicon)      | **UNVERIFIED**  | —       | —                      | Target. CI job `macos-latest` is configured but **CI has never run on a remote** (01.01). No arm64 host was available for local verification.                    |
| Linux x64                        | **UNVERIFIED**  | —       | —                      | Target. CI job `ubuntu-latest` is configured but has never run remotely. No Linux host was available locally.                                                    |
| Linux arm64                      | **Unsupported** | —       | —                      | Outside the initial target matrix; `doctor` warns “outside the initial target matrix”.                                                                           |
| Windows x64                      | **UNVERIFIED**  | —       | —                      | Target. CI job `windows-latest` is configured (gate only; bundle job excluded). Bundle launcher is POSIX `sh`; `package:runner` / `build-bundle` refuse win32.   |
| Any other OS/arch (BSD, musl, …) | **Unsupported** | —       | —                      | No claim.                                                                                                                                                        |

## Honest constraints

- **Node embedding:** the release bundle does **not** ship a Node runtime. Consumers need a system
  Node matching `engines` (`>=24.16.0 <25`) with `node:sqlite` available.
- **Native modules:** production deps include a platform-specific `esbuild` binary, so bundles are
  per OS/arch and are not cross-built by `scripts/build-bundle.mjs` / `package-runner.mjs`.
- **Windows gaps (static):** POSIX `chmod` 0600/0700 is best-effort (skipped in smoke on win32);
  SIGKILL/SIGTERM semantics differ; symlink behaviour differs; the `bin/meitheal` / `bin/platform` launchers are `sh`.
- **Permissions:** on POSIX, `.platform` is `0700` and SQLite files are `0600` after `init`. On
  Windows these modes are not meaningful and checks are skipped rather than faked as pass.
- **Loopback:** runner binds `127.0.0.1` and rejects foreign `Host` with `421`.

## Re-verifying

```bash
pnpm install --frozen-lockfile
pnpm build
node scripts/smoke-packaged.mjs --require-shell --offline-guard --out smoke-<os>-<arch>.json
# or, against a fresh bundle extracted outside the repo:
node scripts/smoke-offline.mjs --out smoke-offline-<os>-<arch>.json
pnpm gate
```

To promote a row to **Verified**, add host description, Node/SQLite versions from
`meitheal doctor --json`, and the command results in the same change. Do not edit `VERIFIED_MATRIX`
in `products/local-runner/src/cli/commands.ts` until that evidence exists.
