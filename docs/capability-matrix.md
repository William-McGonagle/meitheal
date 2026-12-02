# Capability matrix (local runner)

Statuses are honest: `available` | `simulated` | `unavailable`. Discovery via handshake / `GET /_admin/capabilities` / catalog export.

| Capability                              | Status                              | Notes                                                                                                                                                                 |
| --------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identity.local`                        | available                           | Local personas; not hosted SSO                                                                                                                                        |
| `databases`                             | available                           | SQLite logical DBs                                                                                                                                                    |
| `schemas`                               | available                           | Publish/deploy/diff                                                                                                                                                   |
| `apps`                                  | available                           | Install/link/release                                                                                                                                                  |
| `functions`                             | available                           | Nested invoke + grants                                                                                                                                                |
| `ui`                                    | available                           | Protocol UI host path (opt-in). Default apps: React guests (`@meitheal/guest/react`); `@meitheal/ui` / `@meitheal/ui-protocol` are optional packs, not scaffold deps. |
| `events`                                | available                           | At-least-once; runner must be up for schedules                                                                                                                        |
| `data`                                  | available                           | Authorized gateway                                                                                                                                                    |
| `workflows`                             | available                           | Durable interpreter                                                                                                                                                   |
| `workspace.export`                      | available                           | Disk bundles                                                                                                                                                          |
| `email` / `ai` / `http` / `connections` | simulated (fixtures) or unavailable | Fixtures return `{simulated:true}`; outbound HTTP default-deny                                                                                                        |
| `cloud.bridge`                          | unavailable                         | No hosted platform (ADR-0004 / ADR-0009)                                                                                                                              |

Required unknown capabilities block install; optional ones degrade with explicit status.
