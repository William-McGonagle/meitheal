# ADR-0009: Hosted exporter/importer bridge is out of scope (spec 14.08)

- Status: Accepted (2026-12-01)
- Spec: Phase 14.08

## Decision

No hosted platform exists (owner decision; ADR-0004). Spec item **14.08** (future hosted
exporter/importer contract and cloud bridge boundary) is **N/A** for the local product.

The local runner:

- Consumes portable workspace bundles **from disk only** (`platform workspace export|import`).
- Does **not** implement remote cloud authentication, pull/push, or deploy.
- Fails any hosted-bridge capability with structured `CAPABILITY_UNAVAILABLE` rather than
  fabricating success.

A separate hosted CLI extension may later consume the same on-disk bundle format; that work is
explicitly outside this repository until a hosted platform exists.

## Consequences

- Progress/spec mark 14.08 as N/A with this ADR referenced.
- Bundle format (14.05–14.07) remains the portability seam for a future hosted adapter.
