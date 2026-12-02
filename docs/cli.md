# CLI commands

Verified against `meitheal --help` from `@meitheal/local-runner` (built `dist/bin.js`). Exit codes: `0` success, `1` runtime error, `2` usage. Prefer `--json` for machine output. Resolve workspace with `--workspace <dir>` or cwd walk-up; never guess between workspaces.

Primary binary: **`meitheal`**. `platform` is a legacy alias for the same entrypoint (ADR-0014).

## Workspace lifecycle

| Command                              | Notes                                 |
| ------------------------------------ | ------------------------------------- |
| `meitheal init [directory] [--name]` | Atomic workspace init                 |
| `meitheal status`                    | Read-only status                      |
| `meitheal doctor`                    | Environment + workspace diagnostics   |
| `meitheal start [--background]`      | Loopback runner; optional detach      |
| `meitheal stop`                      | Graceful stop of verified lock holder |
| `meitheal dev`                       | Start + watch linked source overlays  |
| `meitheal logs [--follow]`           | JSON-lines runner log                 |
| `meitheal open [--no-open]`          | Single-use browser exchange link      |
| `meitheal version`                   | CLI/runner version                    |

## Identity and grants

| Command                            | Notes                                   |
| ---------------------------------- | --------------------------------------- |
| `meitheal user list\|add\|disable` | Local personas (not hosted Better Auth) |
| `meitheal grant list\|add\|revoke` | Default deny; revocation is immediate   |

## Databases / schemas / migrations

| Command                                                                                   | Notes                                                   |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `meitheal database list\|create\|info\|backup\|seed`                                      | Aliases are names, never paths                          |
| `meitheal schema list\|show\|diff\|publish\|deploy\|verify`                               | Immutable published IR                                  |
| `meitheal migration plan\|dry-run\|run\|list\|status\|recover\|rollback\|restore\|retire` | Expand/backfill/activate; restore never overwrites live |
| `meitheal adapter put\|show\|list`                                                        | Explicit compatibility mappings                         |

## Apps / releases

| Command                                                                          | Notes                                     |
| -------------------------------------------------------------------------------- | ----------------------------------------- |
| `meitheal app create\|types\|validate\|build\|inspect`                           | No package manager runs                   |
| `meitheal app link\|unlink\|links`                                               | Trusted source for `dev` (not an install) |
| `meitheal app install\|upgrade\|list\|info\|disable\|enable\|uninstall\|cleanup` | Grants/schemas approved separately        |
| `meitheal release list\|plan\|apply\|rollback`                                   | Immutable snapshots                       |

## Runtime surfaces

| Command                                                               | Notes                          |
| --------------------------------------------------------------------- | ------------------------------ |
| `meitheal function list\|call\|logs`                                  | Requires running runner        |
| `meitheal ui views\|render`                                           | Protocol tree for agents       |
| `meitheal event list\|publish-test\|deliveries\|dead-letters\|replay` | At-least-once; explicit replay |
| `meitheal job list\|enqueue\|cancel\|show\|retry`                     | Durable jobs                   |
| `meitheal schedule list\|create\|pause\|resume\|delete\|fires\|run`   | Only while runner process runs |
| `meitheal workflow list\|run\|test\|runs\|approvals\|decide`          | Durable interpreter            |

## Catalog / workspace bundles / upgrade

| Command                                                                    | Notes                                                            |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `meitheal types`                                                           | Authorized catalog + `AGENTS.md` under generated dir             |
| `meitheal catalog export [--out] [--as-user] [--as-role] [--cursor-rules]` | Same catalog; optional `platform.cursor-rules.mdc`               |
| `meitheal mcp serve [--port] [--allow-invoke]`                             | Loopback MCP catalog adapter (read-only; invoke opt-in reserved) |
| `meitheal workspace export\|import\|backup\|restore`                       | Disk bundles; no cloud bridge                                    |
| `meitheal upgrade` / `meitheal upgrade diagnose`                           | Control-DB upgrade helpers                                       |

## Limitations

- No cloud login or hosted pull/push (ADR-0004 / ADR-0009).
- `--trust` is required when extracting `app.ts`.
- Schema approval (`--yes-schemas`) is independent of grant approval (`--yes-grants`).
