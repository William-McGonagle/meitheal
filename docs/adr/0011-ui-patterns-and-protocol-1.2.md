# ADR-0011: UI patterns layer and protocol 1.2 polish

- Status: Accepted (2026-12-01); **app-authoring default superseded by ADR-0012** (React guests + own HTML/CSS). Patterns remain for optional protocol UI.
- Spec: Phase 10 (remote UI), ADR-0005 (Astryx host), ADR-0010 (UI host / file routes)

## Context

Reference CRM Customers rendered as a sparse stack of primitives: duplicate host/app titles, debug status strings, no empty CTAs, scalar-only table cells, and no content max-width. For **protocol UI**, guests cannot ship CSS into the trusted shell; quality has to come from protocol props, host mapping, and opinionated authoring helpers. (Default apps now use React guests with their own CSS — ADR-0012.)

## Decision

1. **Keep Astryx as the only trusted control-plane design system** (ADR-0005). Optional protocol apps author `@meitheal/ui` → `@meitheal/ui-protocol` only (no raw CSS in the shell document).
2. **Add a patterns layer** in `@meitheal/ui` (`PageHeader`, `Toolbar`, `PaginationBar`, `EmptyCollection`, `StatusBadge`, `DataListLayout`, `RecordLayout`) that composes primitives into SaaS page chrome. Patterns are recommended defaults; primitives remain fully available for custom layouts.
3. **Bump UI protocol to 1.2.0** (additive; 1.0/1.1 still accepted):
   - `EmptyState.actions` (label + actionRef + optional button variant)
   - Rich `Table` cells: `{ kind: 'text' | 'badge' | 'link', … }` (scalars remain valid)
   - `Table.density` (`compact` | `normal`)
   - Layout `maxWidth` (`sm` | `md` | `lg` | `xl` | `full`) on Box/Stack/Grid/Card
   - Badge `info` variant
4. **Host chrome**: full-bleed / Apps catalog routes use `chrome="app"` so the app owns the H1; shell provides a bounded `.shell-app-frame`. Wire previously ignored `Card.tone` / `Divider.tone`.
5. **Reference apps** (CRM, Notes, Invoicing) adopt patterns so scaffolds and demos show the intended look.

## Consequences

- Apps that only use primitives still work; quality improves when they adopt patterns.
- Protocol minor bump requires host/renderer updates; clients advertising `^1.0.0` negotiate 1.2.0.
- Marketing-landing expressiveness (arbitrary gradients/fonts) remains out of scope for remote UI; freedom is composition + tokens + patterns.
