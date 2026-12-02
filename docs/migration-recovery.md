# Migration and recovery

See also `docs/upgrade.md` for runner/control-DB upgrades.

## Data migrations

1. `meitheal migration plan|dry-run` — no side effects.
2. `meitheal migration run` — backup → expand → backfill → validate → activate.
3. On interrupt: `meitheal migration recover` resumes journaled steps.
4. `meitheal migration rollback` when prior generation remains; may require `--acknowledge-data-loss` after post-activation writes.
5. `meitheal migration restore --confirm` copies pre-migration backup to a **new** directory.
6. `meitheal migration retire` drops unused non-active generations only when unpinned.

## Workspace backup / restore

- `meitheal database backup` / workspace backup uses SQLite online backup + integrity checks + manifest.
- Restore targets empty/new directories; never silent overwrite.
- `meitheal workspace backup|restore|export|import` for bundle workflows (local disk only).

## Crash consistency

- Control migrate backs up before pending migrations.
- Stale runner locks recover with higher fencing epochs.
- Doctor surfaces newer-than-supported control DBs as structured errors.
- Never silently delete user data to repair errors.
