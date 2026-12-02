# Runner and control-database upgrades

This document covers **local runner** upgrades only. There is no hosted platform (ADR-0004); hosted wording in Phase 17.x is N/A.

## Principles

- **No silent auto-updates** of the runner binary. You install a new CLI/runner yourself.
- Control-database migrations are **non-destructive**: each migration runs in its own transaction with a journal row (ADR-0006). A failed migration rolls back; user data is never deleted to “repair” errors.
- **Backup before upgrade.** Applying pending control migrations always writes an online SQLite backup first (`node:sqlite` backup API, not a blind file copy of WAL databases).
- **Newer-than-supported workspaces are refused** with a structured `CONFLICT` / `reason: newer-database` error. There is no automatic downgrade.

## Compatibility diagnostics

```bash
meitheal upgrade diagnose --workspace <dir> --json
meitheal doctor --workspace <dir> --json
```

| Diagnosis kind         | Meaning                                                  | Action                                       |
| ---------------------- | -------------------------------------------------------- | -------------------------------------------- |
| `current`              | Control DB matches this runner’s migrations              | None                                         |
| `needs-upgrade`        | Pending migrations exist (older workspace, newer runner) | `meitheal upgrade` or start (backs up first) |
| `newer-than-supported` | DB has migrations this runner does not know              | Install a newer runner; do not downgrade DB  |
| `drift` / `gap`        | Checksum mismatch or non-contiguous applied set          | Restore from backup; do not auto-repair      |
| `empty`                | No control DB yet                                        | `meitheal init` / first start                |

Supported control schema version is the latest shipped migration id (currently exported as `CONTROL_SCHEMA_VERSION` from `@meitheal/adapter-sqlite`).

## Upgrading a workspace

1. Stop the runner: `meitheal stop --workspace <dir>`
2. Install the new runner/CLI package (manual; no auto-update).
3. Optionally inspect: `meitheal upgrade diagnose --workspace <dir> --json`
4. Apply: `meitheal upgrade --workspace <dir> --json`
   - Creates `.platform/backups/control-upgrade-<timestamp>/control.sqlite`
   - Applies pending migrations in order
5. Start: `meitheal start --workspace <dir>`

Starting a runner with pending migrations also backs up then migrates (same path). Prefer an explicit `meitheal upgrade` when you want a clear audit point.

Dry run (no writes):

```bash
meitheal upgrade --dry-run --workspace <dir> --json
```

## Rollback / recovery

| Situation                               | Recovery                                                                                                                                            |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Failed migration (error mid-upgrade)    | Transaction rolled back; retry `meitheal upgrade`. Prior backup retained                                                                            |
| Want pre-upgrade control DB             | Copy `control.sqlite` from the upgrade backup dir over the live file **only while the runner is stopped**, after verifying `PRAGMA integrity_check` |
| Workspace created by a **newer** runner | Install a runner that knows those migrations; never strip journal rows                                                                              |
| Corrupted control DB / failed integrity | Restore from a verified workspace backup (`meitheal database backup` / workspace backup); never delete live data to “fix”                           |
| Interrupted data (schema) migration     | Runner startup runs `recoverMigrations`; lands fully-old or fully-new                                                                               |

Destructive recovery of business data always restores into a **new directory** and requires explicit confirmation (see Phase 05). Control-DB rollback is restore-from-backup only—there is no reverse SQL migrator.

## What this does not cover

- Publishing/replacing the runner binary itself (Phase 17.06)
- App release upgrade/rollback (`meitheal app upgrade` / `meitheal release rollback`)
- Hosted / cloud bridge upgrades (N/A — no hosted platform)
