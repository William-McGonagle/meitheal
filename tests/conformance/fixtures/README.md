# Portable conformance fixtures

JSON manifests + expected outputs for `@meitheal/conformance`.

- Subjects implement adapters and call `run*Conformance`.
- A **local** pass is not proof of hosted execution or dialect parity (ADR-0004: hosted N/A).
- Publish the harness so a future host can run the same fixtures.
