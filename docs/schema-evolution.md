# Schema evolution

## Model

- Schema **id + version** are separate from database binding and physical **generation**.
- Published versions are immutable (control-DB triggers).
- Deploy creates a new physical generation side-by-side; activation switches the binding after validation.

## Diff classification

Stable-ID `diffSchemas`:

- rename by stable id → patch
- additive fields → minor
- breaking / needs-mapping → major

## Compatibility adapters

- Automatic: renames, nullable adds, proven-lossless casts.
- Explicit mappings required for enum/boolean changes, splits/merges, lossy casts.
- Old-client patches preserve unknown newer fields.
- Permission lineage follows physical stable field ids through adapters.

## Migration lifecycle

`plan → backup → expand → backfill → validate → activate → (optional) contract`

- Interrupted runs resume via durable journal (`migration recover`).
- Cross-file sets are sequential, not globally atomic.
- `migration restore --confirm` writes to a **new** directory only.
- Rollback only while prior generation remains compatible; destructive acknowledge flags are explicit.

## Owner approval

Schema changes are approved independently from app grants (`--yes-schemas` / `--approve-all-proposed-schemas` vs grant flags).
