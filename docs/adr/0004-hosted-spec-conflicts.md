# ADR-0004: No hosted platform; contract decisions are final for the local tool

- Status: Accepted (2026-11-30; supersedes the earlier "companion hosted spec missing" version)
- Spec: header of `LOCAL_PLATFORM_BUILD_SPEC.md`

## Context

The local spec refers to a companion `PLATFORM_BUILD_SPEC.md` and a hosted platform. Owner clarified: **there is no hosted platform.** This repository is a local tool to test the idea, plus an SDK that developers and AIs use to build apps for it. A hosted draft written earlier in the session was deleted.

## Decision

- Contract choices made in Phase 01 are **accepted as authoritative**: ID prefixes (`ws_ usr_ svc_ ins_ rel_ evt_ cor_ env_`), `sha256:` digests, protocol `1.0.0`, the closed error-code set, canonical wire encodings, `@meitheal/*` namespace.
- **Versioning is identical to npm**: version parsing, ordering and range matching are delegated to the `semver` package (the implementation npm uses), with wire-hygiene rules (canonical version spelling, non-empty range).
- Hosted-only requirements in the spec (hosted exporter/importer bridge 14.08, hosted conformance results 15.06, parity claims) are **out of scope** until a hosted platform exists. Portability seams (ports, conformance harness, runtime-kind field) are kept because they are cheap and make the SDK independent of the runner, but nothing is built or tested for a hosted target.
- `runtime.kind` retains a reserved `hosted` value in the schema; no code path implements it.
