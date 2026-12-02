# Quickstart (local platform)

Accurate to the current monorepo. There is **no hosted platform** (ADR-0004).

The CLI binary is **`meitheal`**. `platform` is a documented legacy alias for the same binary.

## Prerequisites

- Node `>=24.16.0 <25`, pnpm `>=9.15.0 <10`
- macOS/Linux developer machine (Windows not verified yet — Phase 17.01)

## Create a workspace

```bash
meitheal init ./my-workspace --name demo
cd ./my-workspace
meitheal doctor
meitheal start          # foreground loopback runner on 127.0.0.1
# other terminal:
meitheal open           # single-use browser session
```

`meitheal start --background` detaches; `meitheal stop` stops the verified lock holder.

## Scaffold an app (React guest UI)

```bash
# from the workspace root — create + link in one step
meitheal app create customer-notes --directory ./apps/notes --link --trust
cd ./apps/notes
pnpm install            # CLI never runs a package manager
meitheal app add resource note --database notes --no-api   # optional CRUD recipe
meitheal app types --trust
meitheal dev            # watch + overlay; last-good retained on break
meitheal open
```

Scaffold includes `routes/notes/page.tsx` (React guest). `schemas/`, `functions/`, and `api/` are discovered — no need to list them in `app.ts`.

HTTP APIs (optional): add `api/**/route.ts` (or via `app add resource`), then:

```bash
meitheal api-key create --app customer-notes --name local --scope-route '*'
# GET/POST http://127.0.0.1:<port>/api/apps/customer-notes/v1/…
```

Or build once and install an immutable artifact:

```bash
meitheal app types --trust
meitheal app validate --trust
meitheal app build --trust --out ./artifact
meitheal app install ./artifact --yes-grants --yes-schemas
```

## Author UI

- Pages: `routes/**/page.tsx` with `metadata` + default React export (`@meitheal/guest/react`)
- Slots: `slots/<name>/slot.tsx` for interface contributions
- Guests run in sandboxed cross-origin iframes with **your own HTML/CSS** (Astryx is control-plane shell only; optional inside a guest if you add it)

## Test before install

```ts
import { createTestWorkspace, createTestSession } from '@meitheal/testkit';
import { startRunner } from '@meitheal/local-runner';
// or: import { createLocalTestWorkspace } from '@meitheal/local-runner';

const ws = await createTestWorkspace({ startRunner });
try {
  const session = await createTestSession(ws.port, ws.adminKey, 'owner');
  // …call APIs…
} finally {
  await ws.dispose();
}
```

Doubles are named `*Fixture*` / `createInProcess*`; integration helpers use real SQLite.

## Discover contracts for agents

```bash
meitheal catalog export --out ./catalog
# optional Cursor rule:
meitheal catalog export --out ./catalog --cursor-rules
```

Writes `catalog.json`, JSON Schema, `AGENTS.md`, grants/functions/schemas/events/UI slots (authorization-filtered; no secrets).

## Limitations

- Unsupported capabilities return `CAPABILITY_UNAVAILABLE` — do not invent success.
- App code must not import runner/adapter/compiler packages or open `.platform/` DBs.
- Local pass of conformance ≠ hosted dialect parity (no hosted adapter exists).
