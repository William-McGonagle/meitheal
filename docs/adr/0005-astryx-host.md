# ADR-0005: Astryx as the trusted shell design system

- Status: Accepted (2026-11-30)
- Spec: §0 (trusted shell), Phase 01.07, 10.04, 17.07

## Verified facts

- Astryx is Meta's open-source design system: <https://astryx.atmeta.com/>, source <https://github.com/meta/astryx>. Currently **beta** (0.7.17); API may change between releases.
- npm scope is `@astryxdesign/*` (not `astryx`, which is an unrelated placeholder). Packages used: `@astryxdesign/core`, `@astryxdesign/theme-neutral`, `@stylexjs/stylex` (peer, `^0.19.0`), and `@astryxdesign/cli` (devDependency, for agent docs/theme generation only).
- **License: MIT** for core, theme-neutral, cli and `@stylexjs/stylex`; redistribution in the runner's bundled shell is permitted with copyright/licence notices (to be collected into the notices file in 17.06). Theme fonts ship inside the theme package (woff2 with licences in `fonts/`).
- Requires React >= 19. Peer-version of themes is pinned to the exact core release; all `@astryxdesign/*` packages must be upgraded together.

## Decision

- All three `@astryxdesign/*` runtime packages and the CLI are pinned **exactly** to 0.7.17 and upgraded as one set.
- Use the **plain-CSS path** (prebuilt Astryx stylesheets, `<Theme>` wrapper from a generated `src/astryx-themes.ts`). No StyleX compiler plugin or babel is added until we write our own `stylex.create()` code.
- Only the trusted host (`apps/local-shell`, later `packages/ui-renderer`) **must** use `@astryxdesign/*` for the control-plane / platform admin chrome. Enforced by `scripts/check-boundaries.mjs` for portable packages.
- **Apps do not use Astryx by default.** Default app UI is React guests under `routes/` / `slots/` with the app’s own HTML/CSS (ADR-0012). Apps may optionally depend on Astryx (or any CSS) **inside the guest iframe**, or opt into serializable `@meitheal/ui` protocol trees — neither is required for scaffolds or reference apps.
- Shell CSP stays strict (`default-src 'self'`, no inline scripts). `frame-src` is `'none'` by default and may allowlist the local guest origin when React guests are enabled (ADR-0012). Verified in a browser for the trusted document: Astryx renders under it, only loopback origins are requested, no inline scripts.

## Lifecycle scripts reviewed

`@astryxdesign/core` and `@astryxdesign/cli` declare `postinstall` scripts. Reviewed: they only print a "run `astryx init`" hint, are non-interactive, never fail the install, and make no network calls. pnpm 9 runs them; if we move to pnpm 10 (blocks by default), no allow-listing is needed for functionality. Re-review on every Astryx upgrade.

## Risks

Beta API churn (mitigated by exact pins and the `@meitheal/ui` indirection); theme tokens are scoped to the `<Theme>` wrapper, so the app root paints the page background itself.
