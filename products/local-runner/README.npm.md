# meitheal

Local apps that share one workspace.

Meitheal is an open-source **local runner** and **application SDK**. You author schemas, functions, and React UI as ordinary packages; the runner provides SQLite, policy, jobs, events, and a trusted shell on loopback.

## Install

**Node** `>=24.16.0 <25`

```bash
npm i -g meitheal
meitheal version
```

After a global install, `meitheal` is on your PATH (`platform` is a legacy alias for the same binary).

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

Default login: username `admin`, password `password` (you must change it on first login).

## App model

Filesystem discovery picks up `schemas/`, `functions/`, `interfaces/`, `events/`, `workflows/`, `routes/`, `slots/`, and `api/`. React guests run in sandboxed iframes.

```ts
// app.ts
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

## Related packages

App scaffolds typically depend on the SDK family:

- [`@meitheal/sdk`](https://www.npmjs.com/package/@meitheal/sdk)
- [`@meitheal/manifest`](https://www.npmjs.com/package/@meitheal/manifest)
- [`@meitheal/contracts`](https://www.npmjs.com/package/@meitheal/contracts)
- [`@meitheal/schema`](https://www.npmjs.com/package/@meitheal/schema)
- [`@meitheal/guest`](https://www.npmjs.com/package/@meitheal/guest)
- [`@meitheal/policy`](https://www.npmjs.com/package/@meitheal/policy)
- [`@meitheal/workflows`](https://www.npmjs.com/package/@meitheal/workflows)

## Docs

- [GitHub repository](https://github.com/William-McGonagle/meitheal)
- [Quickstart](https://github.com/William-McGonagle/meitheal/blob/main/docs/quickstart.md)
- [CLI reference](https://github.com/William-McGonagle/meitheal/blob/main/docs/cli.md)

## License

MIT
