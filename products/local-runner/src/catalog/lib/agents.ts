import type { AuthorizedCatalogDocument } from './types.js';

export interface AgentsDocOptions {
  readonly fingerprint?: string;
  readonly generatedAt?: string;
  readonly filtered?: boolean;
  /** App-project mode adds scaffold-oriented rules; workspace mode documents a catalog export. */
  readonly mode?: 'workspace' | 'app-project';
  readonly appId?: string;
}

/**
 * Generate AGENTS.md for coding agents (any vendor). Declares SDK-only usage,
 * catalog-driven discovery, grants, and never-fake-success rules.
 */
export function renderAgentsMd(
  catalog: Pick<
    AuthorizedCatalogDocument,
    'schemas' | 'functions' | 'uiSlots' | 'events' | 'apps' | 'grants' | 'runtime'
  > &
    Partial<Pick<AuthorizedCatalogDocument, 'fingerprint' | 'filtered' | 'generatedAt'>>,
  options: AgentsDocOptions = {},
): string {
  const mode = options.mode ?? 'workspace';
  const fingerprint = options.fingerprint ?? catalog.fingerprint ?? '(none)';
  const generatedAt = options.generatedAt ?? catalog.generatedAt ?? new Date().toISOString();
  const filtered = options.filtered ?? catalog.filtered ?? false;
  const appId = options.appId;

  const lines: string[] = [];
  if (mode === 'app-project') {
    lines.push(`# Agent notes for \`${appId ?? 'app'}\``);
  } else {
    lines.push('# Platform workspace catalog (generated)');
  }
  lines.push('');
  lines.push(`Fingerprint: \`${fingerprint}\``);
  lines.push(`Generated: ${generatedAt}`);
  lines.push(
    filtered
      ? 'Filtered by caller authorization.'
      : mode === 'workspace'
        ? 'Full workspace catalog (CLI / owner context).'
        : 'App scaffold guidance; refresh from `platform catalog export` when integrating.',
  );
  lines.push('');
  lines.push('## Rules for coding agents');
  lines.push('');
  lines.push(
    '- **Read this catalog first** (`catalog.json` / sibling JSON files) before inventing contracts.',
  );
  lines.push(
    '- Declare dependencies and requested grants in `app.ts`; do not invent grants at runtime.',
  );
  lines.push(
    '- Use **only** `@meitheal/sdk`, `@meitheal/manifest`, `@meitheal/schema`, and published contracts.',
  );
  lines.push(
    '- Test with `@meitheal/testkit` (or project tests) **before** `platform app install`.',
  );
  lines.push(
    '- Unsupported features must fail with `CAPABILITY_UNAVAILABLE` — never fabricate success.',
  );
  lines.push(
    '- Do not edit `.platform/` control databases, secrets, tokens, or internal SQLite files.',
  );
  lines.push(
    '- Do not add cloud login, SSO, or hosted infrastructure assumptions (local tool + SDK only).',
  );
  lines.push(
    '- Linked source is not an immutable install; rebuilds need explicit trust (`--trust`).',
  );
  lines.push(
    '- Identity is derived at the trusted boundary — never accept actor/scope from request payloads.',
  );
  lines.push('');
  lines.push('## Supported capabilities (from catalog)');
  lines.push('');
  const caps = catalog.runtime?.capabilities ?? [];
  if (caps.length === 0) {
    lines.push('_No capabilities listed._');
  } else {
    for (const c of caps) {
      const id = String(c['id'] ?? '?');
      const status = String(c['status'] ?? '?');
      const reason = c['reason'] !== undefined ? ` — ${String(c['reason'])}` : '';
      lines.push(`- \`${id}\`: **${status}**${reason}`);
    }
  }
  lines.push('');
  lines.push('## Contents');
  lines.push('');
  lines.push(`- Schemas: ${catalog.schemas.length}`);
  lines.push(`- Functions: ${catalog.functions.length}`);
  lines.push(`- UI slots: ${catalog.uiSlots.length}`);
  lines.push(`- Events: ${catalog.events.length}`);
  lines.push(`- Apps: ${catalog.apps.length}`);
  lines.push(`- Grants (non-secret): ${catalog.grants.length}`);
  lines.push('');

  if (catalog.functions.length > 0) {
    lines.push('## Functions (authorized)');
    lines.push('');
    for (const fn of catalog.functions.slice(0, 64)) {
      lines.push(`### \`${fn.id}@${fn.version}\``);
      if (fn.semantics) lines.push(fn.semantics);
      if (fn.sideEffects?.length) lines.push(`Side effects: ${fn.sideEffects.join(', ')}`);
      if (fn.exampleCall) {
        lines.push('Example call input:');
        lines.push('```json');
        lines.push(JSON.stringify(fn.exampleCall.input, null, 2));
        lines.push('```');
        if (fn.exampleCall.notes) lines.push(fn.exampleCall.notes);
      }
      lines.push('');
    }
  }

  if (catalog.uiSlots.length > 0) {
    lines.push('## UI slots (authorized)');
    lines.push('');
    for (const slot of catalog.uiSlots.slice(0, 64)) {
      lines.push(`- \`${slot.extensionId}\`${slot.semantics ? ` — ${slot.semantics}` : ''}`);
      if (slot.slotContext) {
        lines.push('  Context: `' + JSON.stringify(slot.slotContext) + '`');
      }
    }
    lines.push('');
  }

  if (mode === 'app-project') {
    lines.push('## Commands');
    lines.push('');
    lines.push('| Command | Purpose |');
    lines.push('| --- | --- |');
    lines.push(
      '| `platform app types [--trust] [--check] [dir]` | Regenerate or check `generated/platform/` |',
    );
    lines.push(
      '| `platform app validate [--trust] [dir]` | Layout + manifest + typecheck + portability |',
    );
    lines.push('| `platform app build [--trust] [--out <dir>] [dir]` | Immutable artifact |');
    lines.push('| `platform app inspect <artifact-dir>` | Verify artifact (no code execution) |');
    lines.push('| `platform catalog export` | Refresh authorized workspace catalog |');
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Optional Cursor project rule. Vendor-specific file is optional; content stays portable guidance.
 */
export function renderCursorPlatformRule(
  catalog: Pick<AuthorizedCatalogDocument, 'runtime' | 'functions' | 'schemas'> & {
    fingerprint?: string;
  },
  options: { appId?: string } = {},
): string {
  const caps = (catalog.runtime?.capabilities ?? [])
    .map((c) => `- ${String(c['id'])}: ${String(c['status'])}`)
    .join('\n');
  return `---
description: Platform app engineering rules (generated)
alwaysApply: true
---

- Source of truth for contracts: generated / exported catalog (\`catalog.json\`). Fingerprint: \`${catalog.fingerprint ?? 'unknown'}\`.
- App id: \`${options.appId ?? 'unknown'}\`. Declare deps/grants in \`app.ts\`; use \`@meitheal/sdk\` only in runtime code.
- Test before install. Never fake success; unsupported → \`CAPABILITY_UNAVAILABLE\`.
- Never edit \`.platform/\` DBs or secrets. Identity is derived at the trusted boundary.
- Capabilities:
${caps || '- (none listed)'}
`;
}
