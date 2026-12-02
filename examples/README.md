# Phase 16 reference applications

Independently authored packages that depend only on public `@meitheal/*` SDK packages
(workspace members for monorepo DX; installable via the real compiler artifact flow).

| Directory            | App id              | Role                                                                                      |
| -------------------- | ------------------- | ----------------------------------------------------------------------------------------- |
| `crm/`               | `crm` @ 1.0.0       | `crm.customers@1.0.0`, React guest list/profile routes, `crm.customer.profile` slots      |
| `crm-v2/`            | `crm` @ 2.0.0       | schema v2 upgrade of the same guest UI model (companyName + status); profile interface ^1 |
| `notes/`             | `customer-notes`    | `crm.notes@1.0.0`, list/create, sidebar extension (pinned to customers ^1)                |
| `invoicing/`         | `invoicing`         | `finance.invoices@1.0.0` on `finance` DB, invoice tab, `invoice.paid`                     |
| `followup-workflow/` | `followup-workflow` | event-triggered workflow with local approval + simulated notify                           |
| `seed/`              | —                   | synthetic sample fixtures (no proprietary data)                                           |

Acceptance is covered by `products/local-runner/test/e2e-reference.test.ts`.
