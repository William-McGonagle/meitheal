# API reference (SDK + runner surfaces)

Portable app code uses `@meitheal/sdk` (re-exports `@meitheal/contracts`). The runner exposes loopback HTTP; identity is never taken from request payloads.

## `@meitheal/sdk`

| Export                                  | Role                                                     |
| --------------------------------------- | -------------------------------------------------------- |
| `createClient` / `PlatformClient`       | Handshake, `invoke`, `capabilities`, `requireCapability` |
| `createHttpTransport`                   | Web-only loopback HTTP transport                         |
| `createDbClient` / `createTableClient`  | Friendly-name DB client over `FunctionDbHandle`          |
| `FunctionCtx` / `FunctionHandler`       | Trusted function context types (auth, db, events, …)     |
| `UiViewDescriptor` + mount/action types | Remote UI protocol types                                 |

Unsupported optional APIs must surface `CAPABILITY_UNAVAILABLE`.

## Manifest / schema (authoring)

| Package                                  | Entry points                                                                                                                                       |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@meitheal/manifest`                     | `defineApp`, `defineFunction`, `defineEvent`, `defineInterface`, `defineWorkflowRef`                                                               |
| `@meitheal/schema`                       | `defineSchema`, `table`, `t.*`, validators                                                                                                         |
| `@meitheal/guest/react`                  | Default app UI (React guests, own HTML/CSS)                                                                                                        |
| `@meitheal/ui` / `@meitheal/ui-protocol` | **Opt-in / shell-only.** Serializable protocol trees for the Astryx host — not the app authoring default. Scaffolds and reference apps omit these. |
| `@meitheal/workflows`                    | Portable workflow IR + `TestClock`                                                                                                                 |

## Loopback HTTP (local runner)

| Surface                                     | Auth                                          | Notes                            |
| ------------------------------------------- | --------------------------------------------- | -------------------------------- |
| `POST /rpc/handshake\|invoke\|capabilities` | Scoped invocation token or cookie+Origin+CSRF | Transport conformance suite      |
| `POST /auth/exchange`, `/auth/logout`       | Origin-bound                                  | Single-use codes; CSRF on logout |
| `/_admin/*`                                 | Per-run `admin.key` Bearer; **no Origin**     | CLI only                         |
| `/api/*`                                    | Session cookie + Origin + CSRF                | Shell + data/UI gateways         |
| `GET /healthz`                              | None                                          | Instance fencing                 |

## Data gateway

`POST /api/data/query` (and explain/export/import tools) — policy before schema lookup; field/row authorization; no raw SQL to apps.

## Catalog

`meitheal catalog export` writes machine-readable authorized catalog (`kind: platform.authorized-catalog`, `formatVersion: 1`) plus `catalog.schema.json`. Enrichment (semantics, side effects, example calls, slot context) lives in the local-runner catalog lib.

## Testing

`@meitheal/testkit`: in-process fixtures (`createInProcessTransport`, `*Fixture`) and runner-backed helpers (`createTestWorkspace` + injected `startRunner`, personas, grants, clocks, invoke/events/workflows/UI). Convenience binder: `createLocalTestWorkspace` from `@meitheal/local-runner`.
