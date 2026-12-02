# ADR-0010: UI host process split and file-based app routes

Status: accepted (2026-12-01); **partially superseded by ADR-0012 for app UI runtime**  
Supersedes: the “shell served by the same runner HTTP server” detail in ADR-0008 (RPC/tokens/CSP decisions remain).

## Context

App authors need Next-like file routing (`routes/**/page.tsx`, `slots/**/slot.tsx`) and full-bleed page ownership (a CMS should _be_ the page). The local product must stay portable to a future cloud where the UI host, control-plane, and app backends run on different servers. Apps must not load JavaScript into the trusted shell origin.

## Decisions

1. **Compile-time file routes → manifest IR.** `page.tsx` / `slot.tsx` are authoring conventions. The compiler discovers them and synthesizes manifest `views` / extension contributions. **v1 app runtime (ADR-0012):** file routes compile to React guests (`uiMode: 'react-guest'`), not protocol `defineView` trees. Protocol/`@meitheal/ui-protocol` remains for the trusted shell host path and legacy mounts. No Next.js server, RSC, or app JS in the shell.
2. **Two logical servers, one browser origin.** Control-plane owns auth, `/api`, `/rpc`, `/_admin`, UI session gateway, and dispatch. UI host owns static shell assets, SPA deep-link fallback, and client routing. Locally a **gateway** binds the public loopback port and proxies control-plane paths so cookies, CSRF, and `connect-src 'self'` stay same-origin (ADR-0007/0008). Optional private `--control-port` for debugging.
3. **Full-bleed app routes.** Matched app/interface routes render without platform chrome. Platform admin UI lives under `/_platform/*`.
4. **Dynamic segments.** `[param]` directories map to `:param` route segments (Next App Router style).
5. **Explicit contracts remain.** `defineInterface` / `defineExtension` stay for surface contracts; file slots are sugar that merge into the same contribution model.

## Consequences

- Packaging and `platform start` still expose one public URL by default.
- Shell gains a catalog-driven URL router; CRM-specific composition pages are removed.
- Hosted deploy can drop the local gateway and point the UI host at a remote control-plane without changing app authoring.
