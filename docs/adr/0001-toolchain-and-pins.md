# ADR-0001: Toolchain and version pins

- Status: Accepted (2026-11-30)
- Spec: §0, Phase 01.01

## Decision

- Node **24.16.0** (Active LTS at time of writing; pinned in `.nvmrc`, `engines`, CI). pnpm **9.15.0** via `packageManager`.
- Turborepo for task orchestration, pnpm workspaces, Vitest for tests, esbuild for app artifacts (later phases), Zod 4 for wire validation. All versions are exact (no `^`) in the root manifest.
- **TypeScript is pinned to 6.0.3, not the newest release (7.x).** `typescript-eslint` 8.74 declares peer support for `<6.1.0`; using TS 7 would run lint with an unsupported compiler. Revisit when typescript-eslint supports TS 7.
- `@types/node` is pinned to the 24.x line to match the runtime.
- Portable packages (`contracts`, `sdk`) compile with `lib: ["ES2022","WebWorker"]` and `types: []` so Node-only APIs are a type error, not just a lint failure.
- Library packages build with `tsc` (project references via `tsconfig.build.json`); `tsc -p tsconfig.json` typechecks src and tests without emitting.

## Consequences

Every dependency was verified to exist on npm with an OSI-compatible license (MIT / Apache-2.0 / ISC) at adoption. A full license audit is a Phase 17.07 gate.

## Known issue

Zod 4 classic makes the SDK Worker bundle ~800 KiB unminified. Evaluate `zod/mini` or tree-shaking before the first SDK release (tracked in `docs/progress.md`).
