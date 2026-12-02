# Trusted-code limitations

## Trust model

- The local runner, CLI, and shell are **trusted**.
- Installed / linked app code runs in supervised child processes but is still **local code on your machine**.
- Trusted application code can bypass OS-level restrictions that the gateway enforces for HTTP/RPC callers. This is not a security certification (Phase 17.02).

## What the gateway does enforce

- Default-deny grants; identity derived at the trusted boundary.
- Origin/Host/CSRF on browser routes; admin routes refuse Origin.
- No raw SQL endpoint for apps; parameterized gateway only.
- Capability honesty: unavailable/simulated never fabricate success.

## What it does not claim

- Isolation equivalent to a multi-tenant hosted platform.
- Protection against a malicious app that the owner deliberately installed with trust.
- Hosted parity or cloud account security properties.
