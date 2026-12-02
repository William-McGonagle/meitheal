<div align="center">
  <img src="docs/assets/meitheal-logo.png" alt="Meitheal" height="96" />
  <h1>Meitheal</h1>
  <p>Local apps that share one workspace.</p>
  <p>
    <a href="docs/quickstart.md">Quickstart</a>
    ·
    <a href="docs/cli.md">CLI</a>
    ·
    <a href="docs/api-reference.md">API</a>
    ·
    <a href="examples">Examples</a>
    ·
    <a href="docs/adr">ADRs</a>
  </p>
</div>

---

Meitheal is an open-source **local runner** and **application SDK**. You author schemas, functions, and React UI as ordinary packages; the runner provides SQLite, policy, jobs, events, and a trusted shell on loopback.

## Getting Started

**Node** `>=24.16.0 <25` · **pnpm** `>=9.15.0 <10`

```bash
pnpm install && pnpm build

meitheal init ./my-workspace --name demo
cd ./my-workspace

meitheal app create ./apps/notes --id customer-notes
cd ./apps/notes && pnpm install && cd ../..

meitheal app link ./apps/notes --trust
meitheal dev
meitheal open
```

Or run the reference CRM + Notes + Invoicing workspace:

```bash
pnpm demo:reference
```

See [docs/quickstart.md](docs/quickstart.md).

## App model

Filesystem discovery ([ADR-0013](docs/adr/0013-app-authoring-dx.md)): `schemas/`, `functions/`, `interfaces/`, `events/`, `workflows/`, `routes/`, `slots/`, and `api/` are picked up automatically. Grants for invoke/read are derived. React guests run in sandboxed iframes ([ADR-0012](docs/adr/0012-react-guest-runtime.md)).

```ts
// app.ts — id + data grants; everything else is discovered
import { defineApp } from '@meitheal/manifest';

export const app = defineApp({
  id: 'crm',
  name: 'CRM',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'db' }, { id: 'log' }],
  grants: [{ resource: 'db/crm/table/tbl_customer', operations: ['create', 'read', 'update'] }],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
```

```ts
// functions/list-customers.ts — contract + handler together
export const listCustomers = defineFunction({
  id: 'crm.customers.list',
  /* …zod input/output, access grants… */
  handler: async (ctx, input) => {
    /* real SQLite via ctx.db */
  },
});
```

```tsx
// routes/customers/page.tsx — React guest page
export const metadata = { id: 'crm.customers.list', title: 'Customers', route: '/customers' };
export default function Page() {
  /* useInvoke('crm.customers.list') */
}
```

```bash
meitheal app create notes --directory ./apps/notes --link --trust
meitheal app add resource note --database notes
meitheal app types --trust && meitheal dev
# HTTP: meitheal api-key create --app notes --name local --scope-route '*'
```

## Examples

| App                                                        | Role                                 |
| ---------------------------------------------------------- | ------------------------------------ |
| [`examples/crm`](examples/crm)                             | Customers schema + profile interface |
| [`examples/notes`](examples/notes)                         | Sidebar contribution on the profile  |
| [`examples/invoicing`](examples/invoicing)                 | Separate SQLite DB + record tab      |
| [`examples/followup-workflow`](examples/followup-workflow) | Event-triggered approval workflow    |

## Documentation

- [Quickstart](docs/quickstart.md)
- [CLI](docs/cli.md)
- [Capability matrix](docs/capability-matrix.md)
- [Schema evolution](docs/schema-evolution.md)
- [Trusted-code limitations](docs/trusted-code-limitations.md)
- [Bundle format](docs/bundle-format.md)
- [Releasing](docs/releasing.md)
- [Build spec](LOCAL_PLATFORM_BUILD_SPEC.md)

## Repo layout

```text
packages/*             SDK + adapters
products/local-runner  meitheal CLI + runner
apps/local-shell       trusted shell
examples/*             reference apps
tests/conformance      portable contract suite
docs/                  guides + ADRs
```

## Developing

```bash
pnpm install
pnpm gate   # boundaries, lint, typecheck, build, test, SDK consumer
```

Progress: [docs/progress.md](docs/progress.md)

## License

[MIT](LICENSE) · [licensing notes](docs/licensing.md)
