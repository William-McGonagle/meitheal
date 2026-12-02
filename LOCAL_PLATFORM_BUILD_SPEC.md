# Open-source Platform SDK and Local Runner — Cursor Master Build Specification

**Status:** implementation requirements, not implemented software.  
**Audience:** Cursor, Codex, Claude Code and human maintainers.  
**Scope:** the standalone single-workspace platform and portable public application SDK.  
**Relationship:** companion to `PLATFORM_BUILD_SPEC.md`; preserves its application contracts and core invariants while replacing hosted infrastructure with local adapters. This document governs the local repository. Package namespace `@meitheal/*` is provisional.

## 0. Non-negotiable engineering rules

- [ ] Read this entire specification, inspect the repository, and maintain `docs/progress.md`. Work in phase order, in tested vertical slices. Do not mark requirements complete until implementation and acceptance evidence exist.
- [ ] Use strict TypeScript, pinned Node LTS, pnpm workspaces and Turborepo. Use Zod for wire validation, esbuild for application artifacts, Vitest for unit/integration tests and Playwright for browser tests. Verify installed dependency APIs and licenses before adoption; all snippets in this document are target APIs.
- [ ] Maintain two independent public product boundaries: SDK and local runner. The SDK must never depend on runner internals, SQLite, Node-only built-ins, cloud credentials or hosted service SDKs. The runner consumes public SDK contracts and implements their transport. Shared packages must have explicit ownership and dependency direction.
- [ ] Keep application code identical across local and hosted execution when the declared capabilities are supported. No `if (local)` branches required for ordinary app logic. Unsupported features fail with structured `CAPABILITY_UNAVAILABLE`, not fabricated successes.
- [ ] Core is designed for exactly one workspace per runner instance. No organizations, tenant switching, hosted resource provisioning, billing, marketplace, enterprise SSO, hosted deployment, multi-region operation or enterprise administration. Multiple independent local directories are allowed, but never share implicit state.
- [ ] Real SQLite databases, real functions, real UI and durable local events are required. Mocks are explicitly selected only for testing or external integrations. No in-memory production substitute.
- [ ] Workspace owns data; applications propose and consume schemas. Uninstall never drops shared tables. Published versions are immutable; exact versions are pinned. Automatic compatibility is limited to provably safe cases. Never claim distributed ACID across databases.
- [ ] Default deny at trusted gateway. Even a single-user workspace must enforce installation and actor grants, field/row restrictions, function permissions, revocation and input validation. The local OS owner is trusted and can modify files; local permissions are not a defense against that owner.
- [ ] Local v1 executes explicitly trusted developer-reviewed application code only. Separate app processes and scoped RPC reduce accidental interference but are not a security sandbox. Do not run arbitrary downloaded or AI-generated code automatically, and do not claim a child process, Worker simulator, VM module or browser Worker prevents malicious code accessing the host. Public untrusted execution is out of scope unless independently verified containment is implemented.
- [ ] Trusted **control-plane shell** uses Astryx. Apps default to `@meitheal/guest/react` file routes/slots with **their own HTML/CSS** in cross-origin sandboxed iframes (ADR-0012) — never load app JS into the shell origin. Optional: apps may use serializable `@meitheal/ui` protocol trees, or pull Astryx/other CSS into the guest iframe. No raw HTML/scripts in the trusted shell document. Prefer file-based `routes/` + `slots/` (ADR-0010).
- [ ] Default to loopback listeners, private local files, explicit trusted-code approvals, no secrets in fixtures or generated metadata, no automatic external network calls, no silent destructive migrations. Use atomic writes, bounded operations, audit trails and recoverable states.
- [ ] All first-party examples use the same public SDK, capability broker and policies. No privileged demo paths. Record material design decisions as ADRs and limitations in documentation. Run lint, typecheck, tests and builds at phase gates.

## 1. Repository and product boundaries

Recommended: one public monorepo with independently versioned publishable packages and two product groups. The hosted platform may live in a separate repository and consume the exact same published packages. Do not copy source or maintain a second incompatible SDK.

```text
platform-core/
  products/
    sdk/                   # SDK documentation, examples, product release config
    local-runner/          # CLI entry point, lifecycle, distribution
  packages/
    contracts/             # wire envelopes, errors, capability negotiation
    schema/                # schema DSL and canonical IR
    compatibility/         # pure adapter planning and translation
    query/                 # dialect-neutral query AST
    policy/                # shared policy primitives (trusted enforcement)
    sdk/                   # defineApp, defineFunction, ctx and transport client
    ui/                    # remote UI authoring components and hooks
    ui-protocol/           # versioned component and action wire format
    workflows/             # portable workflow DSL/IR
    compiler/              # Node-only app build, manifest extraction, file-route discovery
    typegen/               # generated workspace types and agent metadata
    testkit/               # public test utilities
    create-app/            # independent app scaffolder
    core/                  # trusted provider-neutral registry/gateway/orchestration
    adapter-sqlite/        # SQLite data/control persistence and dialect
    adapter-local/         # files, processes, queue, scheduler, clock
    ui-renderer/           # trusted Astryx component mapping (may live in local-shell until extracted)
  apps/
    local-shell/           # UI host: static Astryx shell, SPA deep links, /_platform admin
    docs/
  examples/
    crm/                   # routes/…/page.tsx file pages + interface surface
    notes/                 # slots/…/slot.tsx contributions (customer-notes app id)
    invoicing/             # slots/…/slot.tsx record-tab contribution
  tests/conformance/       # reusable runner/hosted contract suite
  docs/adr/
  docs/progress.md
  .cursor/rules/
  pnpm-workspace.yaml
  turbo.json
```

Dependency direction: applications → public SDK/UI/schema/workflows → contracts. Runner → core/compiler/typegen/local adapters/renderer → contracts. Core depends on abstract ports, not SQLite or cloud providers. Node tooling may consume portable contracts, never the reverse. Use package exports and automated boundary checks. `@meitheal/generated` is workspace-local generated code, not a globally published package.

### Required technology choices

| Layer | Local implementation |
|---|---|
| SDK | TypeScript, Zod, portable Worker-compatible JS |
| Control database | SQLite, Drizzle migrations for runner-owned metadata |
| Business databases | Separate SQLite file for each logical database; trusted schema compiler and parameterized query gateway |
| SQLite driver | Evaluate pinned better-sqlite3 or supported Node SQLite; choose one via ADR, verify packaging on supported OSs |
| CLI | Node CLI with typed command parser; commands below are canonical targets |
| Local API | Loopback HTTP JSON RPC with scoped sessions and protocol negotiation (control-plane); browser reaches it via same-origin gateway |
| Backend execution | Separate trusted-development app processes, Worker-compatible API subset; evaluate Miniflare for parity, never as security certification |
| UI | Default: React guests (`routes/`/`slots/`, own HTML/CSS). Control-plane shell: Astryx. Optional protocol trees via `@meitheal/ui` → Astryx host mapping. |
| Jobs/events | SQLite durable queue/outbox/inbox, local scheduler |
| Storage | Workspace-private files plus metadata, immutable content digests |
| Tests | Vitest, Playwright, real disposable SQLite files, portable conformance suite |

**Local UI architecture (ADR-0010):** do **not** require a Next.js server for the local product. Use a static React/Astryx shell with shared renderer and wire contracts so a future hosted shell can stay compatible. Locally:

1. **Control-plane** — private loopback server: auth, `/api`, `/rpc`, `/_admin`, UI session gateway, function dispatch, SQLite. No shell static assets.
2. **UI host** — serves built shell assets, SPA deep-link fallback for extension-less paths, catalog-driven client routing.
3. **Same-origin gateway** — public loopback port (`platform start` default URL): proxies control-plane paths; serves UI host for everything else. Cookies/CSRF/`connect-src 'self'` stay one origin. Optional private `--control-port` for debugging.
4. **Full-bleed apps** — matched app/interface routes render without platform chrome. Platform admin lives under `/_platform/*`.
5. **File-based authoring** — compile-time discovery of `routes/.../page.tsx` and `slots/<name>/slot.tsx` synthesizes manifest `views` / extension contributions. Dynamic `[param]` directories map to `:param`. **v1 default:** pages/slots are React guests (`uiMode: 'react-guest'`, ADR-0012) — **no app JS on the shell origin**, no RSC/Next runtime. Protocol trees remain a shell/host path, not the app authoring default.

### What is included / excluded

Included: schemas, versioning, databases, registry, grants, local users, functions, interfaces, extensions, events, durable jobs/workflows, schedules, storage, configuration, local release planning, CLI, catalog, type generation, testing and import/export. Excluded: enterprise identity and governance, tenant administration, managed connector/OAuth infrastructure, paid AI services, cloud deployment, billing, marketplace and untrusted hosting. Optional services may expose explicit test adapters; no external service is needed for the reference workspace.

## 2. Workspace on disk and process model

```text
my-workspace/
  platform.workspace.json   # stable workspace ID, format version, settings
  platform.lock.json        # exact active app/schema/interface/runtime pins
  apps/                     # optional local source projects
  .platform/                # gitignored runtime state
    control.sqlite
    databases/<stable-id>.sqlite
    artifacts/<sha256>/
    files/<sha256>
    staging/
    logs/
    backups/
    run/                    # PID, lock, port, ephemeral credentials (private)
  .platform-generated/      # types and authorized catalog, not secrets
```

One runner owns writes per workspace directory. Acquire an OS-backed lock or equivalent robust fencing; never rely solely on a PID file. Bind to 127.0.0.1 by default and validate Host/Origin; browser session bootstrap must not expose a permanent admin token in URLs. Browser actions are authenticated, CSRF protected and brokered. App children get narrow invocation credentials, not host tokens or DB paths. Logs and state use restrictive filesystem permissions where supported. Do not put workspace databases, secrets or session tokens in Git.

`.platform/run/` records the **public gateway port** (and may record the private control-plane port). `platform start` / `dev` bring up both logical servers behind one public URL by default.

### App project layout (file routes)

Conventional app directories under an app project root (in addition to `schemas/`, `functions/`, `interfaces/`, …):

```text
my-app/
  app.ts                      # defineApp (views/extensions may be omitted when discovered)
  backend.ts                  # optional handler overrides (handlers usually in functions/)
  routes/
    customers/page.tsx        # → /customers  (React guest; metadata + default export)
    customers/[customerId]/page.tsx  # → /customers/:customerId
  slots/
    notes-panel/slot.tsx      # → extension contribution (React guest slot)
  interfaces/                 # defineInterface contracts (route + slots) when owning a surface
```

`defineInterface` / explicit `defineExtension` remain for contracts and non-file cases. File discovery must merge into the **same** manifest IR — never a second incompatible page system. Default file routes compile to `react-guest` mounts (ADR-0012); optional protocol/`defineView` remains for explicit protocol UI.

The default environment is the local workspace itself. No production/staging environment registry is required; use separate directories for isolated copies, and temporary directories for tests. Preserve environment IDs as opaque protocol scope if required by hosted contracts; the runner supplies a fixed local scope internally.

## Phase 01 — Foundation and package graph

**Goal:** independently consumable SDK and runnable local product skeleton.

- [ ] 01.01 Initialize monorepo, exact toolchain versions, package exports, TS references, lint, formatting, CI and changeset/release policy. (partial in docs/progress.md: MIT set; remote CI never run)
- [x] 01.02 Define public package dependency rules; test that an SDK consumer installs without SQLite or runner dependencies and bundles for a Worker target.
- [x] 01.03 Define portable branded IDs, semantic versions, canonical JSON, digest rules, dates/decimal/bigint wire encodings, pagination, structured errors, correlation IDs and capability descriptors.
- [x] 01.04 Define transport interface, handshake (SDK/protocol/runtime ranges), invocation envelope, caller scope and capability discovery. Include structured errors for unsupported protocol and capability.
- [x] 01.05 Define trusted ports for registry, database, artifact store, dispatcher, queue, clock and UI session store. Keep cloud SDKs out of core.
- [x] 01.06 Set up test fixtures and a conformance harness parameterized by transport; test malformed inputs and protocol negotiation.
- [x] 01.07 Initialize CLI and version/doctor commands; initialize Astryx shell with supported setup; build shell into distributable assets.

**Exit gate:** fresh checkout builds both products; SDK-only consumer compiles for Worker; local CLI and shell build independently; boundary checks pass.

## Phase 02 — Workspace lifecycle and minimal control plane

**Goal:** persistent single-workspace runner with a basic identity and policy layer.

- [x] 02.01 Implement `platform init [directory]`, workspace discovery from cwd, stable ID, file format version, atomic initialization, `status`, `doctor` and recovery of interrupted init.
- [x] 02.02 Implement local control DB migration system. Tables: workspace metadata, users, roles, assignments, sessions, app/service principals, grants, logical databases, schema versions/deployments, app versions/installations, functions, interface versions/extensions, releases, audit records. Add queue/workflow tables in their phases.
- [x] 02.03 Implement `start`, foreground `dev`, `stop`, optional detached `start --background`, process supervision, graceful shutdown, health, logs and stale-lock recovery. No startup daemon installed automatically.
- [x] 02.04 Bootstrap local owner using CLI-mediated single-use browser session exchange. Add local personas (owner, developer, member, viewer) and test-only actor switching. No SSO/OAuth or external auth provider. Clearly distinguish local identity from hosted Better Auth accounts.
- [x] 02.05 Implement default-deny policy: user, installation, service, delegated intersection; stable resource IDs, operations, fields, row predicates, revocation. Derive identity at trusted boundary, never from arbitrary app input.
- [x] 02.06 Implement bounded loopback RPC, request validation, session expiration, origin/host validation, CSRF protection, scoped invocation tokens, redacted audit/logging.
- [x] 02.07 Build shell navigation: workspace, apps, databases, schemas, functions, interfaces, workflows, logs, settings under `/_platform/*`; hide unfinished features until real.

**Exit gate:** runner restarts with persisted workspace, authenticated shell works, revoked and unauthorized calls fail, a second runner cannot concurrently mutate the same workspace.

## Phase 03 — Real SQLite databases and portable storage semantics

**Goal:** multiple workspace-owned logical databases, each a separate SQLite file.

- [x] 03.01 Implement database registry and `database create/list/info/backup`; use stable internal filenames and validate aliases; never interpret alias as filesystem path.
- [x] 03.02 Enable and test foreign key enforcement, WAL where suitable, busy timeout, connection lifecycle, bounded transactions, parameterized SQL and safe identifier quoting. Serialize writers or implement a documented contention strategy.
- [x] 03.03 Define portable mappings for UUID, text, integer, bigint, decimal, enum, JSON, timestamps, boolean, nullable fields and references. Generate constraints, runtime validators and explicit encoding tests. Never use floating-point storage for exact money.
- [x] 03.04 Define common SQLite/PostgreSQL semantics for sorting, NULL, case sensitivity, comparisons, timestamps, decimal arithmetic and aggregates. Reject unsupported operators rather than returning different results silently. Use capability metadata for dialect-specific features.
- [x] 03.05 Implement trusted transaction and outbox primitives. Same-database transactions only; do not use SQLite ATTACH to expose cross-database ACID unavailable in hosted platform.
- [x] 03.06 Implement consistent per-file backup/restore with SQLite backup API or verified equivalent; do not copy active WAL-backed files blindly. Workspace backup quiesces writes and includes control DB, business DBs and artifact manifest. Verify restore to new directory first.
- [x] 03.07 Build database inventory and safe inspection UI through gateway once available; no direct SQL endpoint exposed to apps.

**Exit gate:** two physical SQLite files persist across restart, transaction rollback works, precision tests pass, backup can be restored independently, app code never receives a database handle.

## Phase 04 — Schema DSL, registry and compiler

**Goal:** shared schema contracts matching hosted SDK.

- [x] 04.01 Implement `defineSchema`, `table`, `t.*`, references, stable field/table IDs, deterministic canonical IR and digest; validate all manifests at registration.
- [x] 04.02 Support IDs, defaults, nullability, enum, uniqueness, indexes, safe check grammar, same-db references, logical cross-db references and platform-user references.
- [x] 04.03 Separate schema ID/version from database binding and physical generation. Store immutable published definitions, dependencies, draft status, deployment fingerprints and applied migration IDs.
- [x] 04.04 Compile IR to safe SQLite DDL with stable physical identifiers; do not run arbitrary SQL supplied by application manifests.
- [x] 04.05 Implement stable-ID schema diff, classify changes, generate preview, type metadata and runtime validators. Support `schema list/show/diff/publish` and `migration plan`.
- [x] 04.06 Add schema UI for catalog, field details, version history and database bindings. Workspace owner approves proposed schema changes independently from app installation.
- [x] 04.07 Test deterministic IR, stable rename detection, invalid defaults, unusual identifiers, references, constraints and immutable versions.

**Exit gate:** an SDK schema compiles to a real database, metadata survives restart, generated canonical IR is usable by a future hosted compiler.

## Phase 05 — Compatibility engine and migrations

**Goal:** old and new applications operate on the same data without silent corruption.

- [x] 05.01 Implement portable adapter IR for read projection, create, patch, predicates, ordering, selection and output validation. Bounded deterministic expressions only; no arbitrary migration code in trusted process.
- [x] 05.02 Automatically derive safe renames, nullable additions, deterministic defaults and proven lossless conversions. Require explicit tested mappings for semantic changes, splits/merges, enum changes and lossy conversions.
- [x] 05.03 Resolve adapter paths against exact pinned schema contracts and physical generation; reject ambiguous/unsupported paths. Preserve unknown fields on old-client patches.
- [x] 05.04 Enforce stable-field permission lineage through transformations, including filters, sorts, aggregates and relations.
- [x] 05.05 Implement migration plan, backup, dry run, expand/backfill/validate/activate/contract where possible; SQLite table-rebuild migrations must preserve constraints, indexes, foreign keys, IDs and data. Quiesce writes when required; report lock impact honestly.
- [x] 05.06 Journal each migration step, recover interrupted operations, verify row counts and integrity, block drift; atomically activate control-plane release after verification. Cross-file migration is recoverable, not globally atomic.
- [x] 05.07 Implement rollback only when prior contracts remain compatible; destructive recovery restores to a new directory and requires explicit confirmation. Retire old versions only when no pinned dependencies or pending work need them.
- [x] 05.08 Mandatory fixture: v1 customer `{id,name,active}` → v2 `{id,companyName,status,industry?}`. Stable rename is automatic, boolean/status mapping explicit. Old update must not erase industry or unintentionally change an unrelated status. Test old predicates, writes, concurrency and denied fields.

**Exit gate:** v1 and v2 consumers use one dataset simultaneously after migration; unsafe changes are blocked; crash/restart and restore tests pass.

## Phase 06 — Data gateway and public data SDK

**Goal:** real typed data access through one portable API.

- [ ] 06.01 Implement `ctx.db(databaseAlias, schemaContractOrAlias)` with generated record/create/patch/filter/include types; resolve exact versions and physical mapping on server.
- [x] 06.02 Define bounded query AST and compile to parameterized SQLite SQL. Implement `findById`, `findMany`, `create`, `update`, `delete`, `count`, cursor pagination, deterministic ordering and supported aggregates.
- [x] 06.03 Enforce per-operation, row and field policies before SQL; validate incoming writes and returned data. No raw SQL, direct connection, arbitrary identifier or caller-defined role.
- [x] 06.04 Implement record revisions, conditional update, idempotency, bounded batch/transaction, atomic outbox writes and meaningful conflicts.
- [ ] 06.05 Implement same-db joins and bounded cross-db batched relationship resolution; authorize each hop; verify target existence, document races, reject unbounded federated filtering and unsafe cascades.
- [ ] 06.06 Implement authorized record browser, import/export validation and query diagnostics, using same gateway as apps.
- [ ] 06.07 Conformance tests: input/output encoding, null/decimal semantics, filters, pagination, schema adapters, relationships, denied fields, injection, conflict, transaction and retry behavior.

**Exit gate:** SDK consumer reads/writes two real databases with permissions and version translation; no SQLite-specific syntax in app source.

## Phase 07 — SDK manifest, type generation and compiler

**Goal:** independent TypeScript application projects can compile and discover workspace contracts.

- [x] 07.01 Implement `defineApp`, `defineFunction`, schema/interface/event/workflow declarations and manifest validation. Require app ID/version, SDK range, dependencies, provided capabilities, grants, configuration and runtime capability requirements.
- [x] 07.02 Define conventional app tree: `app.ts`, `schemas/`, `functions/`, `interfaces/`, `events/`, `workflows/`, `migrations/`, `tests/`, package.json and lockfile. Use explicit entry points, not ambiguous directory scanning.
- [x] 07.03 Implement immutable build artifact: manifest JSON, separate backend/UI bundles, contract definitions, source provenance, digest, dependency lock, SDK/runtime ranges and checksums. Artifact format shared with hosted platform.
- [x] 07.04 Compile Worker-compatible code with esbuild and strict typechecking; reject unsupported native Node dependencies, raw fs/child process imports and unapproved APIs as portability checks, not security guarantees.
- [x] 07.05 Manifest extraction runs in a separate explicitly trusted build process; avoid executing arbitrary lifecycle scripts by default, no secrets supplied. Import of untrusted archive or package must not execute source before trust approval. Validate archive paths, symlinks and resource limits.
- [x] 07.06 Generate `@meitheal/generated` or stable project-local equivalent from exact workspace lock: schema types, typed function clients, event payloads, surface context, slots, available capabilities. Require regeneration on contract changes, detect stale generation.
- [x] 07.07 Implement `platform app create`, `types`, `validate`, `build`; scaffold pinned SDK, tests, README and AGENTS.md. Separate SDK distribution from runner executable.

**Exit gate:** a project outside the monorepo builds using only published-style SDK packages and produces a portable validated artifact; no privileged packages bundled.

## Phase 08 — Registry, dependency resolution and release lifecycle

**Goal:** install and upgrade independent applications coherently.

- [x] 08.01 Persist immutable app versions and content-addressed artifacts. Reject same ID/version with different digest; source projects remain mutable only in development overlay.
- [x] 08.02 Resolve SemVer requirements to exact schema/function/interface/event/runtime versions; one installed app version per workspace initially; allow multiple schema contracts simultaneously. Detect cycles, incompatible dependencies and route conflicts.
- [x] 08.03 Implement installation plan with requested grants, new schema proposals, migrations, dependencies, supported capabilities and config. Explicitly approve trusted source/digest and permissions; no automatic new grants on upgrades.
- [x] 08.04 Persist immutable release snapshots and atomic active pointer. Pin new invocations to active release; retain compatible in-flight pins and enforce live revocations. Use activation journal and safe recovery after partial migration.
- [x] 08.05 Implement `app install/list/info/upgrade/disable/uninstall`, `release plan/apply/list/rollback`. Uninstall disables functions, extensions, subscriptions and schedules but preserves workspace data. Cleanup is separate, explicit and audited.
- [x] 08.06 Implement app/release administration screens, dependency graph, grant review, configuration and release diff.

**Exit gate:** install two independent apps, upgrade one without changing the other, reject missing dependencies, uninstall without data loss, safely roll back compatible release.

## Phase 09 — Backend execution and app-to-app RPC

**Goal:** executable portable functions with scoped capabilities.

- [x] 09.01 Implement function registry with immutable input/output contracts, effect declarations, permission scope, retry policy, deadlines and exact version resolution.
- [x] 09.02 Implement dispatcher and trusted-development execution adapter. Separate app child processes per installation/version; supervise timeouts, crashes, cleanup and bounded output. No app source imported into control-plane process. Test Worker API parity; document host-access limitations clearly.
- [x] 09.03 Implement scoped capability transport for `ctx.db`, `ctx.apps`, `ctx.auth`, `ctx.config`, `ctx.log`. Derive installation, actor and release from trusted dispatch context; enforce delegated intersection and nested invocation depth.
- [x] 09.04 Validate function inputs/outputs, normalize errors, record correlation IDs, enforce deadline, cancellation and idempotent retries only where allowed. Do not retry ambiguous external side effects automatically.
- [x] 09.05 Implement generated typed app-to-app calls by stable contract ID. No URL/API key configuration in app source; dependencies and invocation grants must be declared.
- [x] 09.06 Implement CLI `function list/call`, function explorer, logs and test invocation with authorized persona selection. JSON mode for agents and scripting.

**Exit gate:** app A invokes app B through declared versioned contract, B reads data through gateway, denied calls fail, crashed child recovers without crashing runner. Trusted-code limitation remains explicit.

## Phase 10 — Remote UI authoring, UI host and file routes

**Goal:** applications provide native-looking full-bleed pages without arbitrary browser code; local UI host is separable from control-plane (ADR-0010).

- [x] 10.01 Implement versioned component/action protocol with allowlisted props, trees, patches, action IDs, state snapshots, sequence numbers, mount/unmount and errors.
- [x] 10.02 Implement `@meitheal/ui` components: Box/Stack/Grid, Heading/Text, Button, Input/TextArea, Select, Checkbox, Table, Card, Tabs, Dialog, Alert, Badge, Image, form primitives; use tokens and approved props only.
- [x] 10.03 Implement server-side serializable state/action renderer as baseline (`defineView` / sessions). UI sessions pinned to artifact/release with deduplication, expiry, recovery and concurrency handling. Do not promise arbitrary hooks until supported. (progress.md)
- [x] 10.04 Implement trusted Astryx host renderer in the UI host/shell. Reject unknown components, unsafe HTML, CSS, links, scripts and unbounded trees; host owns navigation, system prompts, dialogs and DOM. (progress.md)
- [x] 10.05 Implement local transport for UI mount/action/patch, authenticated sessions and capability requests through the **same-origin gateway → control-plane**. No direct app JavaScript loaded in shell origin. (progress.md)
- [x] 10.06 Implement optional richer React guest runtime: cross-origin sandboxed iframes + shell-mediated postMessage bridge (ADR-0012); dual `uiMode` protocol|react-guest; guest assets on a distinct local origin / remote app origin. Dedicated Worker alone is insufficient.
- [~] 10.07 Test forms, tables, keyboard navigation, themes, responsive layout, loading/errors, action replay, malformed messages and absence of iframe/raw scripts. (partial: protocol/gates cover core paths; broaden Playwright coverage)
- [x] 10.08 Split **UI host** (static shell + SPA fallback + client routing) from **control-plane** (APIs/RPC/UI sessions); public gateway preserves one browser origin (ADR-0010).
- [x] 10.09 File-based page discovery: `routes/.../page.tsx` → route pattern (`[param]` → `:param`); `definePage` / `asPage`; compiler merges into manifest `views` and backend `views` map.
- [x] 10.10 Shell routes: platform admin under `/_platform/*`; catalog-matched app routes render full-bleed; deep links survive refresh via SPA fallback.

**Exit gate:** a real app renders a functional page (including deep-linked full-bleed route), submits a form, updates SQLite through its function and receives a UI patch; no arbitrary DOM access; control-plane port is distinct from the public gateway port.

## Phase 11 — Interfaces, extension composition and version negotiation

**Goal:** independently authored apps can extend one another's pages (file slots or explicit extensions).

- [x] 11.01 Implement `defineInterface`, `defineExtension`, typed context, stable slot IDs, accepted component types, multiplicity and action contracts.
- [x] 11.02 Implement routes, page implementations, `Slot`, toolbars, sidebar panels, dashboard widgets, record tabs and row actions; resolve contributions from active release. Prefer file `slots/<name>/slot.tsx` (`defineSlot` / `asSlot`) that merge into the same contribution IR; keep explicit `defineExtension` for non-file cases.
- [x] 11.03 Separate interface contract version, implementation artifact version and UI protocol version. Implement context and protocol adapters for supported changes.
- [x] 11.04 Validate dependencies and slot compatibility before activation; reject removal of required slots; support alternate implementations selected by owner.
- [x] 11.05 Implement visibility/order configuration, role checks, bounded layout and error isolation; no direct access to another app's React state or DOM.
- [x] 11.06 Build interface catalog, slot inspector, extension toggle and preview UI; test v1 extension on compatible v2 surface.
- [x] 11.07 Generic composed interface page in the shell (host view + active contributions); no app-specific hardcoding required for reference CRM/Notes/Invoicing.

**Exit gate (met):** CRM and Notes apps installed independently compose one customer page; removing Notes removes only its contribution, not records or CRM UI. Evidence: `products/local-runner/test/phase11-gate.test.ts` (7 passed).

## Phase 12 — Events, jobs, scheduling and workflows

**Goal:** real durable local automation without hosted queues or workflow services.

- [ ] 12.01 Define versioned event contracts, producer and consumer grants, immutable event IDs, correlation/causation, payload validation and retention.
- [ ] 12.02 Implement same-database transactional outbox for business mutations; relay into durable control DB queue using stable event IDs, leases and idempotent insertion. Recover crashes between transfer and acknowledgment.
- [ ] 12.03 Implement subscription resolution against pinned contracts, consumer inbox/deduplication, retry/backoff, dead letters, replay and bounded recursion/fan-out. Delivery is at least once; external exactly-once is not guaranteed.
- [ ] 12.04 Implement `ctx.events.emit`, `ctx.jobs.enqueue`, job status, attempts, cancellation, deadlines, lease expiration and recovery on restart.
- [ ] 12.05 Implement schedule records with cron/timezone/DST rules, next occurrence, unique occurrence keys, missed-run policy and explicit catch-up limits. Scheduling runs only while runner runs; no promise of execution while computer is off.
- [x] 12.06 Implement portable `defineWorkflow` graph IR with trigger, typed function call, input mapping, conditions, bounded loop, parallel branches, wait, local approval, timeout, retries, compensation and terminal states. Validate graph and type compatibility before activation.
- [x] 12.07 Implement durable interpreter with stable step IDs, persisted results, workflow/release pins, approval state, live authorization checks, crash recovery and idempotent step resumption. Never evaluate arbitrary JS in trusted interpreter.
- [x] 12.08 Implement `ctx.workflows.start`, `platform event replay`, `workflow list/run/test`, `job list/retry`, `schedule list/run`; expose local UI history and approval inbox.
- [x] 12.09 Provide test clock, explicit time advancement, deterministic fixture events, duplicate/reorder tests, failure injection, crash/restart tests and approval denial tests.

**Exit gate:** paid-invoice event triggers CRM workflow, waits for approval, runner stops/restarts, workflow resumes once, duplicated event does not repeat logical effects.

## Phase 13 — Local capability adapters and configuration

**Goal:** useful local services with portable SDK semantics and no cloud credentials.

- [x] 13.01 Implement capability registry with version, input/output contracts, supported modes and grant checks. Return explicit unavailable errors for capabilities not implemented locally.
- [x] 13.02 Implement `ctx.storage` backed by private content-addressed files and SQLite metadata; stream uploads/downloads, validate size/type, deny traversal and unsafe symlinks, authorize each operation. Use scoped expiring download references, not raw file paths.
- [x] 13.03 Implement local installation config with Zod schema, versioned values and UI forms; avoid plaintext secret logging. Do not import cloud secret values; use explicit local mock references. If local secret handling is later needed, use OS credential store and separate opt-in ADR.
- [x] 13.04 Implement `ctx.auth`, `ctx.users`, `ctx.permissions` through limited directory projections; `ctx.log` and audit attribution derive actor server-side.
- [x] 13.05 Implement scoped local cache with TTL and storage limits; optional local notifications stored in control DB; `ctx.realtime` via authorized SSE when supported by UI protocol.
- [x] 13.06 Provide explicit test adapters for `ctx.email`, `ctx.ai`, `ctx.http`, `ctx.connections` and webhooks only where contract fixtures exist; default deny outbound requests. Test adapters label results simulated, record fixture usage and do not deliver messages or incur charges.
- [x] 13.07 Implement structured capability inspection and service fixture configuration; unknown capabilities block required dependencies at installation, optional ones degrade with explicit status.
- [x] 13.08 Test file access, scoped references, cache separation, config validation, redacted logs, simulated service behavior and capability negotiation.

**Exit gate:** example apps use local storage/config/jobs without any network credentials; cloud-only dependency fails clearly; mock email is visibly simulated and sends nothing. (Met via `capabilities-gate.test.ts`; see `docs/progress.md`.)

## Phase 14 — Developer CLI, hot reload and workspace import/export

**Goal:** ordinary development works with any editor or coding agent, online or offline after dependencies are installed.

- [x] 14.01 Implement CLI command groups below with consistent `--workspace`, `--json`, `--help`, exit codes, progress and structured errors. Resolve directory explicitly; never guess between workspaces. No cloud login or account required.
- [~] 14.02 `platform dev` starts local server, watches registered source projects, builds changed artifacts and creates a development overlay. Debounce changes; retain last known-good build on errors; show diagnostics. Do not automatically apply destructive schemas, new grants or incompatible interface changes.
- [x] 14.03 Support `app link ./path` for trusted local source, `app unlink`, `app build`, `app install ./artifact`; linked source is not equivalent to immutable installed release. Never execute new source until its trust scope is approved; clearly state that trust of a watched directory permits subsequent code edits to execute.
- [x] 14.04 Implement `types` and `catalog export` for generated schemas, functions, UI slots, events, grants, runtime capabilities and agent documentation. Filter by actual authorization, exclude secrets, store generation fingerprint.
- [~] 14.05 Define portable workspace export format: manifest version, exact contract versions, logical IDs, dependency pins, artifacts where authorized, optional row exports and file references. Use canonical wire encodings, checksums and bounded streaming. Never require copying raw PostgreSQL files into SQLite.
- [x] 14.06 Implement `workspace import <bundle>` with dry run, schema compatibility, ID/reference validation, sanitized fixture checks, artifact trust review and safe staged activation. Import into new directory by default; never silently overwrite existing records.
- [~] 14.07 Support data modes `none` (schema only), `mock` (synthetic relational fixtures), `sample` (explicit authorized sanitized sample), `snapshot` (explicit authorized export). Preserve IDs or consistently remap references; report truncation/missing relations. Do not claim anonymization from sampling alone.
- [x] 14.08 Define future hosted exporter/importer contract and cloud bridge boundary. Local runner consumes bundles from disk; remote cloud authentication, pull/push and deploy belong to separate hosted CLI extension. No cloud adapter needed for local acceptance.
- [~] 14.09 Implement `workspace backup/restore/export/import`, `database seed`, `logs --follow`, `doctor`; backup includes consistency manifest and recovery instructions. Generated metadata may be regenerated; never export tokens by default.
- [x] 14.10 Test fresh external app scaffold, hot reload, broken build recovery, incompatible change preview, import/export roundtrip, missing artifact, corrupt bundle, offline use and cross-workspace isolation.

**Exit gate:** developer creates/links an app, tests against a complete local workspace with synthetic records, changes source and sees UI reload, exports/imports workspace into new directory, all without cloud accounts.

### Target CLI surface

```bash
# Install runner and initialize one workspace (illustrative package namespace)
pnpm add -g @meitheal/local-runner
platform init ./acme
cd acme
platform dev                         # foreground runner + browser URL
platform status
platform doctor

# Workspace data and app development
platform database create crm
platform database create finance
platform app create customer-notes --directory ./apps/customer-notes
platform app link ./apps/customer-notes
platform types
platform app validate customer-notes
platform app build customer-notes
platform app install ./path/to/artifact --plan
platform release apply <plan-id>      # explicit grant/schema/trust review
platform function call customer-notes.create --input '{"customerId":"cus_1","content":"Follow up"}'

# Inspection, recovery, portability
platform schema list
platform migration plan
platform app list
platform interface list
platform workflow list
platform logs --follow
platform workspace export ./acme.bundle --data none
platform workspace import ./acme.bundle --directory ../acme-copy
platform workspace backup
platform stop
```

Decide exact parser syntax once; ensure docs and executable commands match. `platform dev` must not implicitly publish or deploy anything remotely. Interactive approvals are mandatory for trust/new permissions/destructive changes; noninteractive mode must require an explicit reviewed plan digest, never a blanket unsafe yes flag.

## Phase 15 — Testing SDK, documentation and coding-agent integration

**Goal:** applications can be developed and tested outside the core repository.

- [ ] 15.01 Publish `@meitheal/testkit` with test workspace lifecycle, fixture builders, persona/grant helpers, deterministic clock, function invocation, event replay and UI action harness. Runner-backed integration tests use real SQLite; unit fakes clearly named and selected.
- [ ] 15.02 Add test cases for schema compatibility, permission denial, function version mismatch, nested call delegation, missing dependency, UI slot compatibility, workflows and app uninstall persistence.
- [ ] 15.03 Generate machine-readable authorized catalog from shared IR and JSON Schema. Document types, semantics, side effects, example calls, slot context and supported capabilities. Do not expose private source by default.
- [ ] 15.04 Generate `AGENTS.md` and optional `.cursor/rules/platform.mdc` for app projects: read generated catalog, declare dependencies/grants, use SDK only, test before install, avoid secrets/cloud infrastructure, do not edit internal runtime DBs. Support any coding agent without vendor-specific dependencies.
- [ ] 15.05 Document API reference, CLI commands, quickstart, schema evolution, SQLite vs PostgreSQL behavior, supported JS/React APIs, trusted-code limitations, migration/recovery, bundle format and capability matrix.
- [ ] 15.06 Implement reusable conformance suite with portable fixture manifests and expected outputs. Run against local real adapter; publish harness for future hosted adapter. A local pass is not proof of hosted execution or dialect parity; require hosted results before claiming compatibility.
- [ ] 15.07 Optional MCP catalog/invocation adapter only after core works; loopback and authenticated, same scoped catalog and gateway, read-only discovery default, explicit approval for side effects. No requirement for an embedded AI model or agent service.

**Exit gate:** independent developer follows docs to create, test and install app from clean project; generated metadata allows an agent to discover dependencies without inspecting trusted runner internals.

## Phase 16 — Reference applications and full integration

**Goal:** demonstrate actual cross-application composition, not isolated toy examples.

- [x] 16.01 CRM app proposes `crm.customers@1.0.0`, implements customer list/profile routes, exposes `crm.customer.profile@1.0.0` with sidebar/toolbar/tabs, and publishes typed customer functions.
- [x] 16.02 Customer Notes app independently consumes customer schema/profile contracts, proposes `crm.notes@1.0.0`, exposes list/create functions, extends sidebar, respects per-user permissions.
- [x] 16.03 Invoicing app proposes `finance.invoices@1.0.0` in a different SQLite DB, consumes customer references, contributes invoice tab, exposes create/mark-paid functions and emits paid event.
- [x] 16.04 Add independently installed follow-up workflow triggered by invoice payment, invoking CRM and Notes functions and requiring local approval before a simulated notification. No real external send.
- [x] 16.05 Publish customer schema v2 with stable-ID rename and explicit status mapping. Upgrade CRM while Notes remains pinned to v1; prove old updates preserve newer fields and policies.
- [x] 16.06 Add realistic synthetic dataset with related customers, invoices, notes, multiple local personas, denied records and deterministic event history. No proprietary real-world data.
- [x] 16.07 Add end-to-end automated browser scenario: initialize, install, approve grants, create customer, add note, invoice, pay, approve workflow, restart, upgrade schema, verify old app, uninstall notes, verify records retained, export/import.

**Exit gate:** all reference apps are independently authored packages, use only public SDK contracts, run without network services, compose one coherent UI, and demonstrate versioned data and cross-database relationships.

## Phase 17 — Reliability, packaging and independent releases

**Goal:** reproducible downloadable local platform and independently installable SDK.

- [ ] 17.01 Test supported OS/architecture matrix (initial target macOS arm64/x64, Linux x64, Windows x64 subject to actual verification). Verify SQLite native packaging, paths, process termination, permissions and loopback security; document unsupported combinations. (partial: darwin-x64 only; see docs/platform-support.md)
- [x] 17.02 Red-team local trust boundaries: malformed RPC/UI payloads, origin/CSRF attacks, archive traversal, stale capability replay, denied data access through supported gateway, logs/secrets, dependency scripts, orphaned child processes. Explicitly document trusted application code can bypass OS-level restrictions; no security certification claims.
- [x] 17.03 Test crash consistency: DB migration interrupted, disk full, corrupted artifact, queue delivery interrupted, lock recovery, backup verification, unexpected child exit and invalid config. Never silently delete user data to repair errors.
- [x] 17.04 Benchmark realistic fixture scale: pagination, cross-db batch lookup, adapter translation, UI mount/action, startup and queue throughput. Set documented measured limits; avoid arbitrary claims of production-scale parity.
- [x] 17.05 Publish SDK package family with exact compatibility ranges, semver/changelogs, type declarations, exports, integrity and provenance. Runner pins known-compatible SDK/protocol versions, announces supported ranges and rejects incompatible apps.
- [x] 17.06 Publish runner CLI package and optional downloadable platform-specific bundles with embedded shell assets, dependency/license notices, checksums and upgrade instructions. No provider accounts or remote telemetry required; any future telemetry is opt-in.
- [x] 17.07 Choose open-source license after dependency/license review; **MIT** (owner 2026-12-01). Verify Astryx redistribution terms before bundling. Do not claim full hosted platform is open-source if only SDK and runner are released. (see docs/progress.md / docs/licensing.md; Astryx LICENSE-in-tarball caveat remains)
- [x] 17.08 Implement runner upgrade with control DB version checks, backup, non-destructive migration, compatibility diagnostics and rollback/recovery documentation. No silent auto-updates.
- [ ] 17.09 CI release gates: clean install, offline-after-install smoke test, independent SDK consumer, full conformance, reference workspace E2E, package dependency graph, license checks, security review and changelog. (partial: wired locally; remote CI never run)

**Exit gate:** user installs runner and creates apps on a verified OS without provider credentials; independent SDK release works in external project; complete reference scenario passes from packaged binaries/packages, not only source checkout.

## 3. Target SDK examples (illustrative, implement and test actual APIs)

### App manifest

```ts
import { defineApp } from '@meitheal/sdk';
import notes from './schemas/notes';

export default defineApp({
  id: 'customer-notes', version: '1.0.0', sdk: '^1.0.0',
  requires: {
    schemas: { customers: 'crm.customers@^1.0.0' },
    interfaces: { profile: 'crm.customer.profile@^1.0.0' },
  },
  provides: {
    schemas: [notes],
    functions: ['./functions/create-note.ts', './functions/list-notes.ts'],
    extensions: ['./interfaces/notes-panel.tsx'],
  },
  requestedGrants: [
    { resource: 'crm.customers', operations: ['read'] },
    { resource: 'crm.notes', operations: ['read', 'create'] },
  ],
});
```

### Shared schema

```ts
import { defineSchema, table, t } from '@meitheal/schema';
export default defineSchema({
  id: 'crm.notes', version: '1.0.0',
  models: {
    notes: table({ id: 'tbl_notes', fields: {
      id: t.id({ id: 'fld_note_id' }),
      customerId: t.reference('crm.customers', { id: 'fld_customer' }),
      content: t.text({ id: 'fld_content' }),
      authorId: t.reference('platform.users', { id: 'fld_author' }),
      createdAt: t.timestamp({ id: 'fld_created', default: 'now' }),
    }}),
  },
});
```

### Portable backend function

```ts
import { defineFunction } from '@meitheal/sdk';
import { z } from 'zod';
export default defineFunction({
  id: 'customer-notes.create', version: '1.0.0',
  input: z.object({ customerId: z.string(), content: z.string().min(1).max(5000) }),
  output: z.object({ id: z.string() }),
  effects: ['data.write'],
  handler: async (ctx, input) => {
    const actor = ctx.auth.requireUser();
    const customers = ctx.db('crm', 'customers'); // exact contract resolved from manifest
    const customer = await customers.customers.findById(input.customerId);
    if (!customer) throw ctx.errors.notFound('Customer');
    const db = ctx.db('crm', 'crm.notes@1.0.0');
    const note = await db.notes.create({
      customerId: customer.id, content: input.content, authorId: actor.id,
    });
    return { id: note.id };
  },
});
```

The gateway independently verifies permissions and reference integrity; function-level checks are not a substitute for authorization. `requireUser` and `ctx.errors` are proposed conveniences. No SQLite or PostgreSQL import exists in app code.

### Interface, file page and slot contribution

```ts
import { defineInterface, SLOT_ACCEPTS } from '@meitheal/manifest';
import { z } from 'zod';

export const profile = defineInterface({
  id: 'crm.customer.profile',
  version: '1.0.0',
  kind: 'surface-slot',
  route: '/customers/:customerId',
  context: z.object({ customerId: z.string() }),
  slots: [
    { id: 'toolbar', kind: 'toolbar', accepts: SLOT_ACCEPTS.actions, multiplicity: 'many', required: true },
    { id: 'sidebar', kind: 'sidebar-panel', accepts: SLOT_ACCEPTS.panel, multiplicity: 'many' },
  ],
});
```

```tsx
// routes/customers/[customerId]/page.tsx — discovered → /customers/:customerId (React guest)
import { Slot, useGuestParams } from '@meitheal/guest/react';

export const metadata = {
  id: 'crm.customer.page',
  title: 'Customer',
  route: '/customers/:customerId',
  implements: { interface: 'crm.customer.profile', range: '^1.0.0' },
};

export default function CustomerPage() {
  const { customerId } = useGuestParams<{ customerId?: string }>();
  return (
    <div style={{ fontFamily: 'ui-sans-serif, system-ui, sans-serif', padding: 24 }}>
      <h1>Customer {customerId ?? ''}</h1>
      <Slot name="toolbar" />
      <Slot name="sidebar" />
    </div>
  );
}
```

```tsx
// slots/notes-panel/slot.tsx — discovered contribution into crm.customer.profile sidebar
import { useSlotProps } from '@meitheal/guest/react';

export const metadata = {
  id: 'notes.panel',
  title: 'Notes',
  target: { interface: 'crm.customer.profile', range: '^1.0.0', slot: 'sidebar' },
  contributionId: 'panel',
  extensionId: 'notes.profile',
  order: 10,
};

export default function NotesPanelSlot() {
  const props = useSlotProps<{ customerId?: string }>();
  return (
    <div style={{ padding: 4 }}>
      <h2>Notes</h2>
      <p>Customer {props.customerId ?? '…'}</p>
    </div>
  );
}
```

Default file routes/slots are **React guests** with the app’s own HTML/CSS (ADR-0012). Optional protocol UI (`@meitheal/ui` / `defineView` / `createViewSession`) returns **serializable protocol nodes** mapped through the Astryx host — not React elements in the shell document. Explicit `defineExtension` remains valid; file slots are preferred sugar over the same IR. Guests run in cross-origin frames behind `@meitheal/guest` and must not change portable function/schema/event contracts.

## 4. Required portable capability matrix

| Feature | Local runner | Hosted target |
|---|---|---|
| Versioned schemas, data API, compatibility | Real SQLite adapter | PostgreSQL adapter |
| App registry, dependency resolution, release pins | Real local | Managed control plane |
| Function execution | Trusted local development process | Isolated hosted Workers |
| Interfaces/extensions | React guests (own CSS) + optional protocol→Astryx; file routes/slots → IR | Same protocol; apps may run on separate servers |
| UI hosting | UI host + control-plane behind same-origin gateway | Separate UI host / control-plane / app workers |
| Jobs, events, workflows | Durable SQLite-backed | Managed queues/workflows |
| Files | Local content-addressed store | Managed object store |
| Identity | Local users/personas | Better Auth and enterprise capabilities |
| External services | Unavailable or explicit fixtures | Approved brokered services |
| Scheduling | While runner is running | Managed scheduling |
| Multi-workspace administration, billing, marketplace, SSO | Excluded | Hosted-only |

## 5. Final acceptance checklist

- [ ] SDK installs in a standalone app without installing local runner or SQLite driver.
- [ ] Local runner installs without hosted platform dependencies, credentials or accounts.
- [ ] One workspace directory represents one independent runtime/control plane.
- [ ] At least two real SQLite database files plus distinct control DB exist and persist.
- [ ] Three independently packaged apps share data, invoke functions and extend interfaces.
- [ ] Schema v1 and v2 consumers operate on the same rows after migration.
- [ ] Unsupported migrations, functions, permissions and dependencies fail explicitly.
- [ ] App uninstall preserves shared data; release rollback never silently destroys records.
- [ ] Protocol UI renders through validated Astryx host; React guests only via allowlisted cross-origin frames + bridge (no app JS on shell origin).
- [ ] Public gateway port serves shell/SPA; control-plane listens on a distinct private port; browser shell keeps one cookie origin; guest assets use a distinct origin (local guest port or remote app host).
- [ ] File-based `routes/.../page.tsx` and `slots/.../slot.tsx` compile into manifest views/contributions; deep-linked full-bleed app routes work after refresh; `/_platform/*` hosts admin chrome.
- [ ] Local events and workflow state survive restart; duplicates do not duplicate intended effects.
- [ ] CLI can initialize, scaffold, build, link, install, run, inspect, export and restore workspace.
- [ ] Generated types and agent catalog match exact installed versions and grants.
- [ ] Imports default to schema-only or synthetic data; secrets excluded; artifact trust review required.
- [ ] Reference workspace operates without internet after dependencies/assets installed.
- [ ] Package releases, runtime protocol negotiation, dependency boundaries and conformance tests pass.
- [ ] Documentation states local trusted-code limitations, SQLite dialect differences, scheduling limitations and excluded enterprise/cloud functionality.

## 6. First coding-agent session

1. Read this document and the original hosted specification if available; record conflicts and shared contract decisions in ADRs.
2. Inventory repository. Establish package dependency boundaries and create `docs/progress.md` with all phases unchecked.
3. Implement Phase 01, not the entire platform in one change. Make SDK independent from runner and prove a Worker-target consumer build.
4. Complete verification, record exact commands/results, then advance in order. If a security or provider assumption cannot be verified, leave the gate unchecked and document the blocker.
5. Keep examples executable as implementation evolves; replace illustrative API snippets with tested signatures. Never mark a planned capability implemented based solely on generated documentation.
