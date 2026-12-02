/**
 * ADR-0012 React guest containment gate.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createAppRegistry, openControlDb } from '@meitheal/adapter-sqlite';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { startRunner, type RunningRunner } from '../src/index.js';
import { httpCall } from './http-helpers.js';
import {
  activateApp,
  buildFixtureArtifact,
  makeTmpDir,
  placeArtifact,
  writeAppProject,
} from './exec-helpers.js';

const APP_FILES: Record<string, string> = {
  'app.ts': `import { z } from 'zod';
import { defineApp, defineFunction } from '@meitheal/manifest';

const ping = defineFunction({
  id: 'guest.ping',
  version: '1.0.0',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  access: { grants: [] },
  requires: [{ id: 'log' }],
  handler: async () => ({ ok: true }),
});

export const app = defineApp({
  id: 'guest-demo',
  name: 'Guest Demo',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [{ id: 'log' }],
  functions: [ping],
  views: [
    {
      id: 'guest.demo.page',
      title: 'Guest Demo',
      route: '/guest-demo',
      uiMode: 'react-guest',
    },
  ],
  grants: [
    { resource: 'function/guest.ping', operations: ['invoke'] },
    { resource: 'interface/guest.demo.page', operations: ['read'] },
  ],
  entryPoints: { backend: 'backend.ts', ui: 'guest/main.ts', migrations: [] },
});
export default app;
`,
  'backend.ts': `export const handlers = {
  'guest.ping': async () => ({ ok: true }),
};
export const views = {};
`,
  'guest/main.ts': `document.getElementById('root').textContent = 'guest-ok';
`,
};

describe('ADR-0012 guest UI containment', () => {
  const temps: string[] = [];
  let artifact: Awaited<ReturnType<typeof buildFixtureArtifact>>;
  let runner: RunningRunner | undefined;
  let key = '';
  let cookie = '';
  let csrf = '';
  let origin = '';

  beforeAll(async () => {
    const dir = makeTmpDir('guest-app');
    temps.push(dir);
    writeAppProject(dir, APP_FILES);
    artifact = await buildFixtureArtifact(dir);
    expect(artifact.manifest.entryPoints.ui).toBe('guest/main.ts');
    expect(artifact.manifest.views?.[0]?.uiMode).toBe('react-guest');
  }, 120_000);

  afterEach(async () => {
    if (runner) {
      await runner.stop('test-cleanup').catch(() => undefined);
      runner = undefined;
    }
  });

  afterAll(() => {
    while (temps.length > 0) {
      const d = temps.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  async function boot(): Promise<void> {
    const root = makeTmpDir('guest-ws');
    temps.push(root);
    initWorkspace(root);
    const shell = join(root, 'shell');
    mkdirSync(shell);
    writeFileSync(join(shell, 'index.html'), '<title>c</title>');
    writeFileSync(join(shell, 'apps.html'), '<title>a</title>');
    const paths = workspacePaths(root);
    const { db } = openControlDb(paths.controlDb);
    placeArtifact(db, paths.artifactsDir, artifact.dir, artifact.digest);
    const reg = createAppRegistry(db);
    await activateApp({
      reg,
      manifest: artifact.manifest,
      artifactDigest: artifact.digest,
      approvedGrants: [...artifact.manifest.grants],
    });
    db.close();

    runner = await startRunner({
      root,
      shutdownGraceMs: 300,
      testMode: true,
      shellDir: shell,
    });
    key = readFileSync(adminKeyPath(paths), 'utf8').trim();
    origin = runner.url;

    const code = (
      await httpCall(runner.port, 'POST', '/_admin/exchange', {
        body: {},
        headers: { authorization: `Bearer ${key}` },
      })
    ).body.data.code as string;
    const exchange = await httpCall(runner.port, 'POST', '/auth/exchange', {
      headers: { origin },
      body: { code },
    });
    cookie = (exchange.headers['set-cookie'] as string[])[0]!.split(';')[0]!;
    csrf = exchange.body.data.csrfToken as string;
  }

  it('serves guest SPA on a distinct origin and lists react-guest metadata', async () => {
    await boot();
    expect(runner!.guestPort).toBeGreaterThan(0);
    expect(runner!.guestUrl).not.toBe(runner!.url);

    const shellHtml = await httpCall(runner!.port, 'GET', '/');
    expect(shellHtml.headers['content-security-policy']).toContain(
      `frame-src http://127.0.0.1:${runner!.guestPort}`,
    );

    const views = await httpCall(runner!.port, 'GET', '/api/ui/views', {
      headers: { cookie, origin, 'x-csrf-token': csrf },
    });
    expect(views.status).toBe(200);
    const row = (views.body.data.views as Array<Record<string, unknown>>).find(
      (v) => v.viewId === 'guest.demo.page',
    );
    expect(row?.uiMode).toBe('react-guest');
    expect(String(row?.guestUrl)).toContain(
      `http://127.0.0.1:${runner!.guestPort}/apps/guest-demo/`,
    );
    expect(String(row?.guestUrl)).toContain('shellOrigin=');

    const guestPath = `/apps/guest-demo/1.0.0/index.html`;
    const guestHtml = await httpCall(runner!.guestPort, 'GET', guestPath);
    expect(guestHtml.status).toBe(200);
    expect(String(guestHtml.body)).toContain('ui.js');
    expect(guestHtml.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(String(guestHtml.headers['content-security-policy'])).toContain(
      `frame-ancestors http://127.0.0.1:${runner!.port}`,
    );
    expect(String(guestHtml.headers['content-security-policy'])).toContain('frame-ancestors');
    expect(String(guestHtml.headers['content-security-policy'])).toMatch(
      /frame-ancestors[^;]*'self'/,
    );
    expect(String(guestHtml.headers['content-security-policy'])).toContain("connect-src 'none'");
    expect(String(guestHtml.headers['content-security-policy'])).toContain("frame-src 'self'");

    const guestJs = await httpCall(runner!.guestPort, 'GET', '/apps/guest-demo/1.0.0/ui.js');
    expect(guestJs.status).toBe(200);
    expect(String(guestJs.body)).toContain('guest-ok');
  }, 60_000);

  it('rejects protocol mount for react-guest and blocks guest-origin cookie APIs', async () => {
    await boot();

    const mount = await httpCall(runner!.port, 'POST', '/api/ui/mount', {
      headers: { cookie, origin, 'x-csrf-token': csrf, 'content-type': 'application/json' },
      body: { appId: 'guest-demo', viewId: 'guest.demo.page' },
    });
    expect(mount.status).toBeGreaterThanOrEqual(400);
    expect(String(mount.body?.error?.message ?? mount.body)).toMatch(/react-guest/i);

    // Guest origin is not an auth own-origin — even with a stolen cookie shape, Origin fails closed.
    const guestOrigin = runner!.guestUrl;
    const fromGuest = await httpCall(runner!.port, 'GET', '/api/ui/views', {
      headers: { cookie, origin: guestOrigin },
    });
    expect(fromGuest.status).toBe(403);
  }, 60_000);
});
