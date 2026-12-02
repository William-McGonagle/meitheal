# ADR-0008: Loopback RPC, invocation tokens and the served shell

Status: accepted (2026-11-30); shell hosting detail superseded by ADR-0010 (UI host + control-plane split, same-origin gateway)

## Decisions

- **One protocol, one gateway.** `POST /rpc/{handshake,invoke,capabilities}` carries the same `WireResult` JSON as the
  in-process transport; the shared transport conformance suite runs against it (`products/local-runner/test/rpc.test.ts`).
  The SDK ships a Web-only `createHttpTransport` (fetch), so the same client code runs in browsers, Workers and Node.
- **Identity is derived, never sent.** `invoke` accepts exactly two credentials: a scoped invocation token
  (`Authorization: Bearer pxi_…`) or a browser session (cookie + own `Origin` + HMAC CSRF header). The caller scope is
  built from the credential; request payloads that try to smuggle `scope`/`actor` fail strict validation.
- **Invocation tokens** are HMAC-signed, short-lived (default 5 min, max 1 h), carry a caller scope and an optional
  allow-list of function IDs (`a.b.c` or `a.b.*`). The signing key lives only in the running runner's memory, so tokens die
  with the runner; revocation is a per-run set. They cannot reach `/_admin/*`, `/auth/*` or `/api/*`. Disabling the
  holder invalidates the token at the next call.
- **Honest capabilities.** Discovery reports only `identity.local` as available; every other planned capability is listed
  `unavailable` with a reason, so `connect()` for a missing capability fails with `CAPABILITY_UNAVAILABLE`. With no apps
  installed the real dispatcher answers `NOT_FOUND` for every function.
- **Bounds.** 256 KiB RPC bodies, 16 KiB auth/admin bodies, 64 concurrent invocations (429 `RESOURCE_EXHAUSTED`,
  retryable), protocol deadlines enforced by the core handler.
- **Audit and logs.** Authenticated invocations append to the control DB `audit_records` (function ID, outcome, duration,
  correlation ID, credential kind — never payloads). Unauthenticated denials go to the redacted file log only, so an
  anonymous local caller cannot grow the database.
- **Shell.** The runner serves the prebuilt static shell with a strict CSP (no `unsafe-*`, `frame-ancestors 'none'`),
  `X-Frame-Options: DENY`, `nosniff`, no-referrer; the static handler resolves symlinks and refuses traversal, dotfiles,
  unknown types and NULs. `/api/*` is a small read-only session-authenticated JSON API. Navigation is derived from
  capability discovery AND a registry of implemented views, so unfinished features are hidden mechanically.

## Known limitations

- `/api` role checks (logs: owner/developer, users: owner) are an interim map until the policy engine (02.05) owns every
  decision.
- No rate limit on `/auth/exchange` (256-bit single-use codes); revisit in 17.02.
- Unauthenticated callers can hit `/rpc/handshake` and `/rpc/capabilities` (they reveal only negotiation data).
