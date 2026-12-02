# ADR-0007: Local identity and browser session bootstrap

Status: accepted (2026-11-30)

## Context

The runner serves a browser shell on loopback. There is no hosted platform and no account system (ADR-0004).
The spec requires a CLI-mediated, single-use session exchange, no permanent admin token in URLs, CSRF protection,
and local personas (owner, developer, member, viewer).

## Decision

- **Local identity is not an account.** Users are rows in the workspace control DB with a role. They have no
  password, email or external provider, and nothing here maps to hosted Better Auth accounts.
- **Admin channel.** On start the runner writes a random per-run key to `.platform/run/admin.key` (0600) and
  deletes it on stop. The CLI reads it (OS file permissions are the trust boundary: the local OS owner is trusted)
  and calls `/_admin/*` on loopback. Requests carrying an `Origin` header are refused, so a web page can never use it.
- **Exchange.** `platform open` asks the runner for a single-use code (60 s TTL, 256-bit, only its SHA-256 stored).
  The link puts it in the URL **fragment** (`/#exchange=<code>`), which browsers never send to servers or in
  `Referer`. The shell POSTs it to `/auth/exchange` from our own origin; redemption is atomic.
- **Session.** 256-bit token in an `HttpOnly; SameSite=Strict; Path=/` cookie (name includes the runner port so
  two runners on `127.0.0.1` do not clobber each other). Only the hash is stored. Absolute lifetime 8 h, idle 1 h,
  revocable, disabled users lose access immediately.
- **CSRF.** Mutating browser requests need a matching `Origin` and an `x-csrf-token` derived by HMAC from the
  session token (stateless; re-fetchable through the authenticated `GET /auth/session`).
- **Personas.** One owner (bootstrapped, unique, cannot be disabled) plus `developer|member|viewer` personas added
  by `platform user add`. Roles are labels; permissions come from grants (02.05), default deny.
- **Actor switching is test-only.** `open --as <user>` works only if the runner was started programmatically with
  `testMode: true`; there is no CLI flag that enables it.

## Consequences

- A browser session does not survive a runner restart on a different port; use `platform start --port <n>` for a
  stable origin, or run `platform open` again.
- The exchange endpoint has no rate limit: codes are 256-bit and single-use, so guessing is infeasible. Revisit in 17.02.
- Trusted local code and the OS owner can read `admin.key`; this is by design (spec: local permissions are not a
  defense against the owner).
