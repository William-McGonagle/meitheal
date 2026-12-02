# ADR-0006: Control database migrations are plain checksummed SQL (no Drizzle)

- Status: Accepted (2026-11-30)
- Spec: Technology table ("Drizzle migrations for runner-owned metadata"), Phase 02.02

## Decision

Runner-owned metadata uses an in-house migration runner (`@meitheal/adapter-sqlite`): ordered SQL migrations (`0001_init`, …), each applied in its own `BEGIN IMMEDIATE` transaction together with its `_migrations` journal row, with a SHA-256 checksum per migration.

Why not Drizzle: `drizzle-orm` 0.45 (Apache-2.0) ships drivers for better-sqlite3, libsql, bun, expo, etc., but **no `node:sqlite` driver** (only a generic `sqlite-proxy`), and we chose `node:sqlite` (ADR-0002). The control schema is small, uses SQLite features Drizzle does not model well (triggers, partial indexes, `STRICT`, JSON checks), and the gateway never needs an ORM for it.

## Safety rules (tested)

- Shipped migrations are immutable: a changed checksum is **drift** and refuses to start (`CONFLICT`).
- A database with migrations this runner does not know is **newer**: refuse; no automatic downgrade.
- Applied migrations must be a contiguous prefix of the known list.
- A failing migration rolls back entirely; a migration that leaves `foreign_key_check` violations is rolled back.
- Invariants live in the schema, not just in code: immutable published schema versions / app versions / release snapshots, append-only audit log, one live installation per app, single active-release pointer, JSON validity and alias/filename CHECKs.

Revisit if/when a first-party `node:sqlite` Drizzle driver exists and the schema grows enough to justify it.
