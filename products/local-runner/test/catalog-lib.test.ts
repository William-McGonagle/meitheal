import { describe, expect, it } from 'vitest';
import {
  AUTHORIZED_CATALOG_JSON_SCHEMA,
  authorizedCatalogDocumentSchema,
  enrichCatalogEntries,
  enrichFunctionEntry,
  renderAgentsMd,
  renderCursorPlatformRule,
} from '../src/catalog/lib/index.js';

describe('catalog lib', () => {
  it('enriches functions with side effects, semantics and example calls', () => {
    const fn = enrichFunctionEntry({
      id: 'notes.create',
      version: '1.0.0',
      appId: 'customer-notes',
      inputSchema: {
        type: 'object',
        properties: {
          body: { type: 'string' },
          customerId: { type: 'string', examples: ['cus_1'] },
        },
      },
    });
    expect(fn.sideEffects).toContain('write');
    expect(fn.semantics).toMatch(/notes\.create/);
    expect(fn.exampleCall?.input).toMatchObject({ body: '', customerId: 'cus_1' });
  });

  it('renders AGENTS.md and cursor rules without secrets', () => {
    const enriched = enrichCatalogEntries({
      schemas: [{ id: 'crm.notes', version: '1.0.0', digest: 'sha256:abc' }],
      functions: [{ id: 'notes.list', version: '1.0.0' }],
      uiSlots: [{ extensionId: 'crm.customer.profile/sidebar' }],
      events: [{ id: 'notes.created', version: '1.0.0' }],
    });
    const doc = {
      kind: 'platform.authorized-catalog' as const,
      formatVersion: 1 as const,
      generatedAt: '2026-12-01T00:00:00.000Z',
      filtered: false,
      fingerprint: 'sha256:test',
      runtime: {
        capabilities: [{ id: 'data', version: '1.0.0', status: 'available' }],
      },
      ...enriched,
      apps: [],
      grants: [{ resource: 'db/notes', operations: ['read'] }],
    };
    expect(authorizedCatalogDocumentSchema.parse(doc).kind).toBe('platform.authorized-catalog');
    const md = renderAgentsMd(doc, { mode: 'app-project', appId: 'customer-notes' });
    expect(md).toMatch(/Read this catalog first/);
    expect(md).toMatch(/CAPABILITY_UNAVAILABLE/);
    expect(md).not.toMatch(/password|token_hash|admin\.key/i);
    const rule = renderCursorPlatformRule(doc, { appId: 'customer-notes' });
    expect(rule).toMatch(/alwaysApply: true/);
    expect(AUTHORIZED_CATALOG_JSON_SCHEMA.properties.kind.const).toBe(
      'platform.authorized-catalog',
    );
  });
});
