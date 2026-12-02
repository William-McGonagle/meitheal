# ADR-0003: CLI parser and command syntax

- Status: Accepted
- Spec: Phase 14.01, "Decide exact parser syntax once"

## Decision

- Syntax: `platform <group> [<subcommand>] [<positionals>] [--flags]`, e.g. `platform database create crm`, `platform app link ./path`.
- Parser: Node's built-in `util.parseArgs` behind a typed command table (`products/local-runner/src/cli.ts`). The table drives parsing, `--help` and routing, so docs and executable commands cannot drift.
- Global flags: `--workspace <dir>`, `--json`, `-h/--help`. Workspace is never guessed between candidates.
- Exit codes: `0` success, `1` command failed or a check found errors, `2` usage error.
- `--json` always emits one JSON document: `{ "ok": true, "data": ... }` or `{ "ok": false, "error": WireError }`.
- No blanket `--yes`. Non-interactive approvals will require an explicit reviewed plan digest (Phase 14/08).

## Consequences

No third-party CLI dependency. Subcommand flags are declared per command; unknown flags are usage errors.
