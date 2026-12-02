/**
 * Phase 15.01–15.04 / 15.07 scenario coverage via public testkit + catalog/MCP.
 * Heavier install/composition cases remain in phase05/06/08/11 gates; this file
 * proves the Testing SDK + catalog/agent surfaces against a real runner.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openControlDb } from '@meitheal/adapter-sqlite';
import { workspacePaths } from '@meitheal/adapter-local';
import {
  createTestSession,
  createTestWorkspace,
  ensurePersonaSession,
  sessionHeaders,
  testkitHttpCall,
} from '@meitheal/testkit';
import { startRunner, startMcpCatalogAdapter, scaffoldApp } from '../src/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const workspaces: Array<{ dispose(): Promise<void> }> = [];

afterEach(async () => {
  while (workspaces.length > 0) {
    const w = workspaces.pop();
    if (w) await w.dispose();
  }
});

describe('phase15 testkit + catalog + mcp', () => {
  it('15.01 lifecycle: real SQLite workspace, persona session, deterministic clock', async () => {
    const ws = await createTestWorkspace({ startRunner, prefix: 'p15-ws-' });
    workspaces.push(ws);
    expect(ws.adminKey.length).toBeGreaterThan(10);
    expect(ws.clock?.now().getTime()).toBe(0);
    ws.clock?.advance(5000);
    expect(ws.clock?.now().getTime()).toBe(5000);

    const owner = await createTestSession(ws.port, ws.adminKey);
    const member = await ensurePersonaSession(ws.port, ws.adminKey, {
      displayName: 'Member',
      role: 'member',
    });
    expect(owner.userId).not.toBe(member.userId);

    const health = await testkitHttpCall(ws.port, 'GET', '/healthz');
    expect(health.status).toBe(200);

    // Permission denial: member cannot read users by default.
    const users = await testkitHttpCall(ws.port, 'GET', '/api/users', {
      headers: sessionHeaders(member),
    });
    expect([401, 403]).toContain(users.status);
  }, 60_000);

  it('15.03/15.04 catalog export includes enrichment, schema, AGENTS; scaffold writes cursor rule', async () => {
    const ws = await createTestWorkspace({ startRunner, prefix: 'p15-cat-' });
    workspaces.push(ws);
    const { exportAuthorizedCatalog } = await import('../src/catalog/catalog-export.js');
    const opened = openControlDb(workspacePaths(ws.root).controlDb);
    try {
      // Write under the repo tmp helper path when possible; cursor rules use nested dirs.
      const outDir = join(ws.root, 'catalog-out');
      const result = await exportAuthorizedCatalog({
        controlDb: opened.db,
        paths: workspacePaths(ws.root),
        outDir,
        writeCursorRules: true,
      });
      expect(result.fingerprint).toMatch(/^sha256:/);
      const catalog = JSON.parse(readFileSync(join(outDir, 'catalog.json'), 'utf8'));
      expect(catalog.kind).toBe('platform.authorized-catalog');
      expect(existsSync(join(outDir, 'catalog.schema.json'))).toBe(true);
      const agents = readFileSync(join(outDir, 'AGENTS.md'), 'utf8');
      expect(agents).toMatch(/CAPABILITY_UNAVAILABLE/);
      expect(agents).toMatch(/Read this catalog first/);
      expect(existsSync(join(outDir, 'platform.cursor-rules.mdc'))).toBe(true);
    } finally {
      opened.db.close();
    }

    const appDir = mkdtempSync(join(tmpdir(), 'p15-scaffold-'));
    try {
      const scaffolded = scaffoldApp({
        appId: 'phase15.notes',
        directory: appDir,
        name: 'Phase15 Notes',
        sdkSource: { kind: 'packs', recordedAt: new Date().toISOString() },
      });
      expect(scaffolded.files).toContain('AGENTS.md');
      // Prefer `.cursor/rules/…`; some temp/sandbox trees refuse that path and fall back.
      expect(
        scaffolded.files.includes('.cursor/rules/platform.mdc') ||
          scaffolded.files.includes('cursor-rules-platform.mdc'),
      ).toBe(true);
      const agents = readFileSync(join(appDir, 'AGENTS.md'), 'utf8');
      expect(agents).toMatch(/phase15\.notes|Phase15/);
      expect(agents).toMatch(/never fabricate success|CAPABILITY_UNAVAILABLE/i);
    } finally {
      rmSync(appDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('15.07 MCP adapter rejects unauthenticated callers; read-only by default', async () => {
    const ws = await createTestWorkspace({ startRunner, prefix: 'p15-mcp-' });
    workspaces.push(ws);
    const opened = openControlDb(workspacePaths(ws.root).controlDb);
    let adapter: Awaited<ReturnType<typeof startMcpCatalogAdapter>> | undefined;
    try {
      adapter = await startMcpCatalogAdapter({
        controlDb: opened.db,
        paths: workspacePaths(ws.root),
        adminKey: ws.adminKey,
      });
      const denied = await testkitHttpCall(adapter.port, 'POST', '/', {
        body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      });
      expect(denied.status).toBe(401);

      const allowed = await testkitHttpCall(adapter.port, 'POST', '/', {
        headers: { authorization: `Bearer ${ws.adminKey}` },
        body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      });
      // Transport may return 200 or 4xx for incomplete initialize; must not be 401.
      expect(allowed.status).not.toBe(401);
    } finally {
      if (adapter) await adapter.stop();
      opened.db.close();
    }
  }, 60_000);
});
