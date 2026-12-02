# Supported JS / React APIs

## App backend (functions)

- Portable Web APIs + `@meitheal/sdk` / generated factories only.
- **Forbidden in app bundles:** Node built-ins (`node:fs`, `child_process`, …), `@meitheal/compiler`, `@meitheal/core`, `@meitheal/local-runner`, `@meitheal/adapter-*`, production imports of `@meitheal/testkit`.
- `FunctionCtx` exposes authorized `db()`, events/jobs (when capability available), config/storage fixtures, etc. Missing capabilities → `CAPABILITY_UNAVAILABLE`.

## UI (React)

- **Default:** React guests under `routes/` / `slots/` via `@meitheal/guest/react`, with the app’s own HTML/CSS in a sandboxed iframe (ADR-0012). App scaffolds depend on `@meitheal/guest` and do **not** include `@meitheal/ui`.
- **Control plane:** trusted shell (`apps/local-shell`) uses Astryx and may mount protocol UI trees. Apps do not get Astryx by default; they may add any CSS (including Astryx) inside the guest if they choose.
- **Opt-in (not default):** serializable `@meitheal/ui` → `@meitheal/ui-protocol` trees mapped through the Astryx host (protocol UI / `createViewSession`). These packages remain publishable SDK-family members but are labeled optional in `check-publishable` / releasing docs. Prefer React guests unless you explicitly need protocol trees.
- Slot compatibility is checked at install; crashing contributions are isolated.

## Bundling

- Immutable artifacts: separate backend/UI bundles, manifest JSON, digests, lock, SDK/runtime ranges.
- `meitheal app validate` enforces portability checks before build.
