# SQLite vs PostgreSQL behavior

Local runner uses **SQLite** (`node:sqlite`). A future hosted adapter may use PostgreSQL. Portable query semantics live in `@meitheal/query`.

## Shared decisions (enforced)

| Topic                  | Behavior                                                                          |
| ---------------------- | --------------------------------------------------------------------------------- |
| NULL ordering          | ASC nulls first, DESC nulls last (normalized)                                     |
| Case-insensitive match | ASCII-only fold; Unicode CI → `CAPABILITY_UNAVAILABLE`                            |
| Decimal / money        | Exact TEXT encodings; never IEEE float storage                                    |
| Bigint                 | Wire string; values beyond `Number.MAX_SAFE_INTEGER` supported                    |
| Rejected aggregates    | Float aggregates / `avg(integer\|bigint)` rejected rather than silently differing |
| Cross-DB ACID          | Not provided (no SQLite ATTACH for fake hosted parity)                            |

## Local-only realities

- WAL + writer mutex contention model (documented; not Postgres MVCC).
- Online backup via `node:sqlite` backup API (not file copy of live WAL).
- Capability metadata marks dialect-specific features; local pass ≠ hosted parity (ADR-0004).

## Conformance

`@meitheal/conformance` data suite runs against the real local gateway. Hosted results are required before claiming compatibility — and **hosted is N/A today**.
