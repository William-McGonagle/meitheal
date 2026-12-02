# ADR-0002: SQLite driver — `node:sqlite`

- Status: **Accepted** (2026-11-30; owner preference: simplest / best supported)
- Spec: Technology table, Phase 02/03

## Decision

Use Node's built-in **`node:sqlite`** (`DatabaseSync`, `backup`). No native dependency, no prebuilt-binary matrix, no install scripts. The Node range stays pinned (`>=24.16.0 <25`); the runner declares this in `engines` and `platform doctor` verifies it.

## Verified on Node 24.16.0 (SQLite 3.53.0), macOS

Script run 2026-11-30:

- `PRAGMA journal_mode=WAL` works; `enableForeignKeyConstraints` + `timeout` (busy_timeout) constructor options work and are visible via PRAGMA.
- FK violation raises `ERR_SQLITE_ERROR` with `errcode` 787.
- Parameterized statements; manual `BEGIN`/`ROLLBACK` rolls back.
- **Integers above 2^53 throw `ERR_OUT_OF_RANGE` unless `setReadBigInts(true)` is used** — it never silently loses precision. The gateway must set bigint reads on statements that can return int64.
- `backup(db, path)` online backup of a WAL database produced a copy that passes `PRAGMA integrity_check` (satisfies 03.06; never copy WAL files by hand).
- No `ExperimentalWarning` is emitted on 24.16.0.

## Consequences / risks

- The module's documented stability level is not "stable"; its API may change in later Node majors. Mitigation: all use is confined to the future `adapter-sqlite` package behind `DatabasePort`; Node is pinned to the 24.x line; the driver conformance tests in Phase 03 pin behavior.
- Synchronous API: acceptable for a single-writer, bounded-transaction gateway. Long operations must not run on the event-loop thread of the control server; revisit (worker thread) if benchmarks in 17.04 demand.
- Windows/Linux behavior is **not yet verified** (only macOS so far); tracked in 17.01.
- Rejected alternative: `better-sqlite3` (native build / prebuilt binaries per OS and Node ABI).
