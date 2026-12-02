# ADR-0012: React guest runtime (isolated cross-origin frames)

Status: accepted (2026-12-01)  
Relates: ADR-0005 (Astryx trusted shell), ADR-0008 (gateway/CSP), ADR-0010 (UI host / file routes)  
Spec: Phase 10.06

## Context

Apps need real React (`useState`, `useEffect`, client interactivity) and **their own HTML/CSS**. An earlier path was server-side `defineView` → serializable `@meitheal/ui-protocol` trees rendered by the trusted Astryx shell. File-route React guests are now the **default** app UI; protocol UI remains optional. The control-plane shell keeps Astryx. Phase 10.06 deferred a richer guest runtime until containment properties could be designed.

Hosted targets require apps on separate servers from each other and from the platform. Local must mirror that isolation without putting app JavaScript into the shell origin or giving guests the session cookie.

## Decisions

1. **UI modes.** Views declare `uiMode: 'protocol' | 'react-guest'`. **v1 orthodoxy:** file-route pages/slots are `react-guest` (compiler default). Protocol mode remains for the trusted shell host and explicit legacy mounts — not the app authoring default.

2. **Cross-origin sandboxed iframes.** React-guest views run in `<iframe sandbox="allow-scripts allow-forms allow-same-origin">` whose `src` is a **different origin** from the shell. Locally that is a second public loopback port (`guestPort`). Hosted: the app’s own static origin / CDN. App JS never executes on the shell origin.

3. **Shell-mediated bridge only.** Guests speak a typed `postMessage` protocol (`@meitheal/guest`). They never receive HttpOnly cookies, never call `/api/*` or `/rpc/*` directly, and are not added to the auth Origin allowlist. The shell (same-origin) performs `invoke` / navigate / toast on their behalf after validating messages.

4. **Control-plane shell stays Astryx.** Protocol trees (when used) still render via Astryx in the trusted document. Guest frames are opaque regions with the **app’s own HTML/CSS** by default; the shell may place chrome, toasts, and nested contribution frames around them. Guests may optionally depend on Astryx (or any CSS) inside their iframe; they never import host shell internals.

5. **CSP exceptions are narrow.** Shell CSP changes `frame-src 'none'` to an explicit allowlist of the guest origin(s). Guest documents set `frame-ancestors` to the shell origin only and `Cross-Origin-Resource-Policy: cross-origin` so embedding works. `object-src` stays `'none'`; no `unsafe-inline` / `unsafe-eval` on the shell.

6. **Artifact guest SPA.** Compiler emits browser-platform guest assets (`ui/index.html` + `ui.js`[+map]) when `entryPoints.ui` is present. Local runner serves them from the guest origin under `/apps/{appId}/{version}/`. Portable contracts / manifests / function invoke paths do not change.

7. **Composition.** Host pages and slot contributions may each be protocol or react-guest independently. Nested guests are sibling/child iframes owned by the shell (or a parent guest’s `SlotOutlet` reservation via the bridge). Contribution failures stay isolated to their frame.

8. **Trusted-development posture unchanged.** Guest frames reduce accidental shell contamination and match multi-server deploy topology; they are **not** a claim of hostile-code containment. Local v1 still runs developer-reviewed code only.

## Consequences

- ADR-0005 / ADR-0008 “0 iframes” shell verification applies to the **trusted document** only; allowlisted guest frames are expected when react-guest views are mounted.
- `ui.js` artifact role becomes a real browser SPA (was unused at runtime).
- New portable packages: `@meitheal/guest`, `@meitheal/guest/react`.
- Protocol authoring (`@meitheal/ui`) is **opt-in** for apps that want serializable trees mapped through the Astryx host; React guests with own HTML/CSS are the default.
