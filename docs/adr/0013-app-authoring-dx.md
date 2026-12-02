# ADR-0013: App-authoring DX — discovered definitions, directives, derived grants, API routes

Status: accepted (2026-12-01)  
Extends: ADR-0010 (file routes), ADR-0012 (React guests). Does not change the manifest trust model.

## Context

Authors had to list every schema / function / interface in `app.ts`, re-state each function's access grants at app level (or hit `FUNCTION_GRANT_UNCOVERED`), write the matching handler in a separate `backend.ts` map, and could not expose plain HTTP endpoints. Routes/slots already prove that file location is a good authoring signal.

## Decisions

### 1. Auto-discovery of contract modules

The compiler walks `schemas/**`, `functions/**`, `interfaces/**`, `events/**`, `workflows/**` (`.ts/.tsx/.js/.mjs`; skips dot entries, `node_modules`, `*.test.*`, `*.spec.*`, `__tests__/`, `*.d.ts`) and loads each with the same esbuild+import loader as file routes (`module-loader.ts`). A module export is a definition iff it carries the brand `SchemaDefinition` / `FunctionDefinition` / `InterfaceDefinition` / `EventDefinition` / `WorkflowRefDefinition` (or `WorkflowDefinition`, which is wrapped via `defineWorkflowRef`); other exports are ignored.

- Merge into the manifest happens in `extractManifest`, after the `app.ts` child result and file-route merge (`merge-discovered.ts`), reusing the same manifest conversion code as `buildManifest` (`buildProvidesFromDefinitions`).
- Merge by id; the **file-discovered definition wins**. A `DISCOVERED_DEF_OVERRIDE` warning is emitted only when it _differs_ from an explicit `app.ts` entry (re-listing the same definition is silent). Duplicate ids across discovered files are an error (`DISCOVERED_DUPLICATE_ID`; no re-export barrels).
- Discovered functions/interfaces get the same cross-checks as explicit ones (`FUNCTION_CAPABILITY_UNDECLARED`, `INTERFACE_FUNCTION_MISSING`); the merged manifest is re-validated with `validateManifest`.
- `app.ts` explicit lists keep working. `entryPoints.backend` stays required.

### 2. Next-like string directives

`"use no-auth"`, `"use api-key"`, `"use session"` (single or double quotes) in the file's directive prologue — before the first import / non-directive statement — set `authMode` `none` / `api-key` / `session`. Last auth directive wins. Parsing is lexical only (`packages/compiler/src/directives.ts`, `parseSourceDirectives`), never executes code; unknown directives (`"use client"`) are kept in `raw` and ignored.

- Functions: effective mode = directive ?? `defineFunction({ auth })` ?? `session`. Persisted as `ManifestFunctionProvide.authMode` only when not `session` (absent ≡ `session`, keeps existing digests stable).
- Pages (`routes/**/page.tsx`): `"use no-auth"` persists `ManifestViewDeclare.authMode = 'none'`. `"use api-key"` on a page fails with `CAPABILITY_UNAVAILABLE` (not meaningful; never silently ignored).
- API routes: default `api-key`; directives override (below).
- **`authMode` is a declaration; enforcement lives at the trusted runner/control-plane boundary.** Identity is never taken from request payloads. Until the runner enforces `authMode`, behaviour is unchanged (default deny, session required) — see Follow-ups.

### 3. Derived app-level grants

`deriveRequestedGrants({ functionGrants, functionIds, viewIds, existing })` (`@meitheal/manifest`, portable) returns the union of:

- explicit app grants,
- every function's `access.grants`,
- `{ resource: 'function/<id>', operations: ['invoke'] }` per function,
- `{ resource: 'interface/<viewId>', operations: ['read'] }` per view id.

`unionGrants` merges operations per resource + field allow-list and keeps first-seen order. `buildManifest` applies the derivation before `crossCheck`, so `FUNCTION_GRANT_UNCOVERED` no longer fires for authors who simply omit app-level grants (the check remains for defense in depth). `extractManifest` re-derives after merging discovered functions and file-route views.

These are **requested** grants only. Owner approval at install is unchanged; nothing is auto-approved. The derived set is bounded by `MAX_GRANTS` (128) and is validated by `validateManifest`.

### 4. Co-located handlers / synthesized backend

`compileApp` writes `.platform/build/backend.discovered.ts` whenever it finds `functions/` modules, `api/` routes, or file pages/slots:

- imports the optional `backend.ts` (only if present on disk),
- imports each `functions/*` module as a namespace and registers `handler` of every branded `FunctionDefinition` under its id,
- imports each `api/**/route.*` module and registers `"METHOD /path"` → handler,
- exports `handlers`, `views`, `createViewSession`, `httpRoutes` and a default object.

Precedence for the same function id: **explicit `backend.ts` `handlers` win over co-located handlers.** Rationale: existing apps keep real handlers in `backend.ts` and use `functions/*.ts` as contract + stub; the reverse order silently replaced real implementations with stubs. Authors migrating to co-location delete the `backend.ts` entry. React pages/slots are never imported into the Worker (ADR-0012).

### 5. HTTP API routes

`api/**/route.{ts,tsx,js,mjs}` → public path (`api/v1/customers/route.ts` → `/v1/customers`; `[id]` → `:id`; catch-all segments → `CAPABILITY_UNAVAILABLE`). The module exports HTTP method handlers (`GET POST PUT PATCH DELETE HEAD OPTIONS`, functions only) and a required `metadata = { id, version? }`. The manifest gains `httpRoutes?: ManifestHttpRoute[]` (`id, version, path, methods, authMode, relPath`), validated strictly (bounded, unique ids). The runner mounts routes under `/api/apps/<appId>/…`.

### 6. Control-plane API keys

`authMode: 'api-key'` means the caller presents a control-plane-issued API key (`pak_…`). Keys are minted/revoked via `platform api-key create|list|revoke` (admin channel `/_admin/api-keys`), stored hashed in control DB migration `0010_api_keys`, scoped to an app (route/function ids or `*`), and resolved to a `service` principal **at the trusted boundary**. Missing/invalid/revoked key ⇒ `UNAUTHENTICATED`. Apps never see or choose identity.

## Consequences

- Fewer places to edit per function: define it once in `functions/x.ts`.
- Larger blast radius for extract: discovered modules execute **in the compiler process** (like file routes), not inside the `--permission` child. They run only after `assertTrustValid`; this inherits the trusted-code limitation in `docs/trusted-code-limitations.md`. Moving discovery into the confined child is a possible hardening.
- `@meitheal/manifest` must be rebuilt (`pnpm build`) before the compiler/runner consume the new exports.
- `httpRoutes` / `authMode` are additive optional fields on `manifestVersion: 1`. `validateManifest` is strict, so any consumer must run the updated `@meitheal/manifest` to accept manifests that use them.

## Follow-ups

- [x] Runner: enforce `authMode` for functions, dispatch `httpRoutes` under `/api/apps/<appId>`, resolve API keys at the gateway (`app-http-routes`, `api-key-*`).
- [x] Scaffold: discovery-first `app.ts`, co-located create-note handler with `createDbClient`, React guest page, `app add resource`, `app create --link --trust`.
- [x] Examples: handlers live in `functions/*`; `backend.ts` is a stub (no protocol UI). Events/workflows discovered from `events/` / `workflows/`.
