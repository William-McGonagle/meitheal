# Bundle / artifact format

## App artifact (`meitheal app build`)

Immutable content-addressed directory including:

- Manifest JSON (no handlers/source secrets)
- Backend / UI bundles
- Contract definitions + digests
- Dependency lock + SDK/runtime ranges
- Checksums / provenance fields shared with any future hosted importer

`meitheal app inspect` verifies without executing code.

## Workspace export

Portable workspace bundles: manifest version, exact contract versions, logical IDs, pins, authorized artifacts/row exports. Canonical wire encodings + checksums. Does **not** require copying raw PostgreSQL files into SQLite (ADR-0009).

`meitheal workspace export <dir> --data none|mock|sample|snapshot [--artifacts]` writes a directory (`products/local-runner/src/workspace-bundle.ts`):

| Path                          | Content                                                                                                                                                                                |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.json`               | `kind: platform.workspace-bundle`, `formatVersion: 1`, contract versions, logical IDs, lock pins, data mode + disclaimer, per-file `sha256`/size, optional `omissions[]`; written last |
| `schemas/<id>@<version>.json` | Canonical schema IR                                                                                                                                                                    |
| `schema-dependencies.json`    | `{ "<id>@<version>": [{ schemaId, version }] }`                                                                                                                                        |
| `releases/active.json`        | Active release snapshot (if any)                                                                                                                                                       |
| `linked-apps.json`            | Linked app IDs + trust flag; no absolute paths                                                                                                                                         |
| `artifacts/`                  | Only with `--artifacts`; secret-looking files skipped; import requires `--trust-artifacts`                                                                                             |
| `data/<alias>.json`           | `mock` (synthetic relational placeholders from DDL; no source reads) / `sample` (first N rows, truncation noted); `anonymizationClaim: false`                                          |
| `snapshot/`                   | SQLite online backup + `backup-manifest.json`; `sessions` and `storage_download_refs` rows removed                                                                                     |

Never exported: `.platform/secrets`, session/exchange/download token hashes, internal `_`-prefixed tables, **`ctx.storage` blob contents**. When storage file metadata exists, `manifest.omissions` lists `{ kind: 'storage-blobs', … }` and import warns; copy `.platform/files` separately or re-upload after import. Every listed path is traversal-checked; unlisted files are reported. Bundle members are written as whole files (not streamed).

`meitheal workspace import <bundle> --directory <new-dir> [--dry-run]` verifies checksums, paths, protocol range, schema IR + logical IDs and fixtures before writing; activation is staged then renamed into a new directory. `snapshot` restores the same workspace ID; other modes create a new workspace ID, publish the schema versions (dependency order) and recreate logical databases by alias. Fixture rows are copied to `.platform/import-review/` for `meitheal database seed`, which inserts only (existing keys are kept and reported) and refuses while the runner holds the workspace lock.

## Authorized catalog

`platform.authorized-catalog` v1 JSON (+ `catalog.schema.json`). Grant-filtered; excludes secrets and private source. Fingerprint is canonical-SHA256 of the payload.
