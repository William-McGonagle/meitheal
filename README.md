<div align="center">
  <img src=".github/meitheal-logo.png" alt="Meitheal" height="96" />
  <h1>Meitheal</h1>
  <p>Local apps that share one workspace.</p>
</div>

Meitheal is an open-source **local runner** and **application SDK**. You author schemas, functions, and React UI as ordinary packages; the runner provides SQLite, policy, jobs, events, and a trusted shell on loopback.

## Requirements

- **Node** `>=24.16.0 <25`
- **pnpm** `>=9.15.0 <10` (monorepo / from source)

## Install

```bash
npm i -g meitheal
meitheal version
```

`platform` is a legacy alias for the same binary.

From this monorepo:

```bash
pnpm install && pnpm build
```

## Quickstart

```bash
meitheal init ./my-workspace --name demo
cd ./my-workspace

meitheal app create ./apps/notes --id customer-notes
cd ./apps/notes && pnpm install && cd ../..

meitheal app link ./apps/notes --trust
meitheal dev
meitheal open
```

Default login: username `admin`, password `password` (must change on first login).

## App model

Filesystem discovery picks up `schemas/`, `functions/`, `interfaces/`, `events/`, `workflows/`, `routes/`, `slots/`, and `api/`. Grants for invoke/read are derived. React guests run in sandboxed iframes.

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
```

## Repo layout

```text
packages/*             SDK + adapters
products/local-runner  meitheal CLI + runner
apps/local-shell       trusted shell
tests/conformance      portable contract suite
```

## Developing

```bash
pnpm install
pnpm gate   # boundaries, lint, typecheck, build, test, SDK consumer
```

API details live in JSDoc on the exported packages (`@meitheal/sdk`, `@meitheal/manifest`, `@meitheal/contracts`, …).

## License

[MIT](LICENSE)
