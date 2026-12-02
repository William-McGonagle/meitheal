# ADR-0014: Product brand Meitheal vs on-disk `platform.*` layout

Status: accepted (2026-12-02)  
Relates: ADR-0003 (CLI syntax), product rename session in `docs/progress.md`

## Context

The product brand is **Meitheal** (Irish cooperative work party). Public surfaces already use that name: root package `meitheal`, npm scope `@meitheal/*`, README, and the primary CLI binary `meitheal`. Early workspace layout and wire kinds used the word `platform` (`platform.workspace.json`, `platform.lock.json`, `.platform/`, bundle `kind: platform.workspace-bundle`, catalog `platform.authorized-catalog`, Cursor rule filename `platform.cursor-rules.mdc`). Renaming those paths and kinds would break existing workspaces and complicate upgrades for no user-facing gain while the product is still unreleased to a registry.

## Decision

1. **Public brand and packages.** Product name Meitheal; npm packages `@meitheal/*`; primary CLI binary **`meitheal`**.
2. **CLI alias.** `platform` remains a documented legacy alias of the same entrypoint (`package.json` `bin`, release bundle `bin/platform`). Help/usage prefer the invoked name; docs lead with `meitheal`.
3. **On-disk layout stays `platform.*`.** Workspace discovery, private state, and lock files keep:
   - `.platform/` (private state directory)
   - `platform.workspace.json`
   - `platform.lock.json`
   - related wire identifiers such as `platform.workspace-bundle` / `platform.authorized-catalog` / `platform.cursor-rules.mdc`
4. **No mechanical rename now.** A breaking rename of on-disk paths is deferred until a deliberate migration story exists (format version bump, upgrade path, dual-read if needed). Do not “fix” docs by pretending the directory is `.meitheal/`.

ADR-0003’s parseArgs command table and exit-code rules remain; only the preferred binary name for docs and packaging is `meitheal`.

## Consequences

- Docs and scaffolds teach `meitheal …`; `platform …` still works.
- App code and tooling that open `.platform/` or read `platform.workspace.json` stay correct.
- Future layout rename is an explicit ADR + migration, not a drive-by cleanup.
