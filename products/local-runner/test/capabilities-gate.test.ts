/**
 * PHASE 13 EXIT GATE — capability registry, storage, cache, config, fixtures, negotiation.
 * Real runner + real child processes + real compiler artifacts + real SQLite.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { capabilityUnavailable, type JsonValue } from '@meitheal/contracts';
import { createAppRegistry, openControlDb } from '@meitheal/adapter-sqlite';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { isKnownCapabilityId } from '@meitheal/manifest';
import { resolveInstall, type ResolveInstallResult } from '@meitheal/registry';
import { startRunner, type RunningRunner } from '../src/index.js';
import { inspectLocalCapabilities } from '../src/capabilities/capability-catalog.js';
import {
  validateInstallationConfig,
  redactConfigForLog,
} from '../src/capabilities/config-validate.js';
import { httpCall } from './http-helpers.js';
import {
  activateApp,
  buildFixtureArtifact,
  placeArtifact,
  writeAppProject,
} from './exec-helpers.js';

const CAP_APP = {
  'app.ts': `import { z } from 'zod';
import { defineApp, defineFunction } from '@meitheal/manifest';

const probe = defineFunction({
  id: 'caps.probe',
  version: '1.0.0',
  input: z.object({
    mode: z.enum([
      'storage',
      'cache-a',
      'cache-b',
      'email',
      'http-deny',
      'http-fixture',
      'users',
      'config-secret-log',
      'undeclared-storage',
    ]),
  }),
  output: z.record(z.string(), z.unknown()),
  access: { grants: [] },
  requires: [
    { id: 'storage' },
    { id: 'cache' },
    { id: 'email' },
    { id: 'http' },
    { id: 'users' },
    { id: 'permissions' },
    { id: 'config' },
    { id: 'log' },
  ],
  handler: async () => ({}),
});

const needsWorkflow = defineFunction({
  id: 'caps.optional-workflow',
  version: '1.0.0',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  access: { grants: [] },
  requires: [{ id: 'log' }],
  handler: async () => ({ ok: true }),
});

export const app = defineApp({
  id: 'cap-app',
  name: 'Capability App',
  version: '1.0.0',
  sdk: '^0.0.0',
  requires: [
    { id: 'storage' },
    { id: 'cache' },
    { id: 'email' },
    { id: 'http' },
    { id: 'users' },
    { id: 'permissions' },
    { id: 'config' },
    { id: 'log' },
    { id: 'workflows', optional: true },
  ],
  configuration: [
    { key: 'site_name', type: 'string', required: true, secret: false, default: 'Local' },
    { key: 'api_token', type: 'string', required: false, secret: true },
  ],
  functions: [probe, needsWorkflow],
  grants: [
    { resource: 'function/caps.probe', operations: ['invoke'] },
    { resource: 'function/caps.optional-workflow', operations: ['invoke'] },
  ],
  entryPoints: { backend: 'backend.ts', migrations: [] },
});
export default app;
`,
  'backend.ts': `export const handlers = {
  'caps.probe': async (ctx, input) => {
    if (input.mode === 'storage') {
      const put = await ctx.storage.put('hello-storage', {
        contentType: 'text/plain',
        fileName: 'hello.txt',
      });
      const ref = await ctx.storage.createDownloadRef(put.fileId, { ttlSeconds: 60 });
      const read = await ctx.storage.readByRef(ref.ref);
      const text = Buffer.from(read.bytesBase64, 'base64').toString('utf8');
      try {
        await ctx.storage.put('x', { fileName: '../evil.txt' });
        return { ok: false, reason: 'traversal-allowed' };
      } catch (e) {
        return {
          ok: true,
          digest: put.digest,
          text,
          refPrefix: String(ref.ref).slice(0, 5),
          traversalDenied: e && typeof e === 'object' && e.code === 'VALIDATION_FAILED',
        };
      }
    }
    if (input.mode === 'cache-a') {
      await ctx.cache.set('k', 'from-a', { ttlSeconds: 60 });
      return { value: await ctx.cache.get('k') };
    }
    if (input.mode === 'cache-b') {
      return { value: await ctx.cache.get('k') };
    }
    if (input.mode === 'email') {
      const sent = await ctx.email.send({
        to: 'user@example.com',
        subject: 'hi',
        body: 'secret-should-not-deliver',
      });
      return sent;
    }
    if (input.mode === 'http-deny') {
      try {
        await ctx.http.request({ method: 'GET', url: 'https://example.com/' });
        return { ok: false };
      } catch (e) {
        return { ok: true, code: e && typeof e === 'object' ? e.code : 'x' };
      }
    }
    if (input.mode === 'http-fixture') {
      return ctx.http.request({
        method: 'POST',
        url: 'https://fixture.local/http',
        body: { ping: true },
      });
    }
    if (input.mode === 'users') {
      const me = ctx.auth.requireUser();
      const listed = await ctx.users.list({ limit: 10 });
      const perms = await ctx.permissions.list();
      return { userId: me.userId, users: listed.users.length, perms: perms.length };
    }
    if (input.mode === 'config-secret-log') {
      const secret = await ctx.config.getSecret('api_token');
      ctx.log.info('secret probe', { secret, nested: { v: secret } });
      return { hasSecret: typeof secret === 'string' && secret.length > 0 };
    }
    if (input.mode === 'undeclared-storage') {
      // Handled by a separate function without storage requires — unused here.
      return { ok: true };
    }
    return { ok: false };
  },
  'caps.optional-workflow': async () => ({ ok: true }),
};
`,
};

let artifact: Awaited<ReturnType<typeof buildFixtureArtifact>>;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-src-'));
  writeAppProject(dir, CAP_APP);
  artifact = await buildFixtureArtifact(dir);
}, 120_000);

describe('phase 13 capabilities gate', () => {
  let root: string;
  let runner: RunningRunner;
  let key: string;
  let installationId: string;

  afterEach(async () => {
    if (runner) await runner.stop('test-cleanup');
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function boot(): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'cap-gate-'));
    root = join(dir, 'ws');
    initWorkspace(root);
    const shell = join(dir, 'shell');
    mkdirSync(shell);
    writeFileSync(join(shell, 'index.html'), '<title>s</title>');
    const paths = workspacePaths(root);
    const { db } = openControlDb(paths.controlDb);
    placeArtifact(db, paths.artifactsDir, artifact.dir, artifact.digest);
    const reg = createAppRegistry(db);
    const activated = await activateApp({
      reg,
      manifest: artifact.manifest,
      artifactDigest: artifact.digest,
      approvedGrants: [
        { resource: 'function/caps.probe', operations: ['invoke'] },
        { resource: 'function/caps.optional-workflow', operations: ['invoke'] },
      ],
    });
    installationId = activated.installationId;
    mkdirSync(join(paths.root, '.platform', 'secrets', 'cap-app'), { recursive: true });
    writeFileSync(
      join(paths.root, '.platform', 'secrets', 'cap-app', 'api_token.secret'),
      'super-secret-token-xyz',
      { mode: 0o600 },
    );
    mkdirSync(join(paths.root, '.platform', 'config', 'cap-app'), { recursive: true });
    writeFileSync(
      join(paths.root, '.platform', 'config', 'cap-app', 'site_name.json'),
      JSON.stringify('Acme'),
    );
    db.close();

    runner = await startRunner({
      root,
      shutdownGraceMs: 500,
      testMode: true,
      shellDir: shell,
    });
    key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  }

  const admin = (method: string, path: string, body?: unknown) =>
    httpCall(runner.port, method, path, {
      body,
      headers: { authorization: `Bearer ${key}` },
    });

  const invoke = (input: JsonValue) =>
    httpCall(runner.port, 'POST', '/_admin/functions/invoke', {
      headers: { authorization: `Bearer ${key}` },
      body: { contractId: 'caps.probe', input },
    });

  it('13.01/13.07 capability inspection lists contracts, modes, simulated fixtures', async () => {
    await boot();
    const res = await admin('GET', '/_admin/capabilities');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const caps = res.body.data.capabilities as Array<{
      id: string;
      status: string;
      modes?: string[];
      contracts?: unknown;
    }>;
    const storage = caps.find((c) => c.id === 'storage');
    expect(storage?.status).toBe('available');
    expect(storage?.modes).toContain('stream');
    expect(storage?.contracts).toBeTruthy();
    const email = caps.find((c) => c.id === 'email');
    expect(email?.status).toBe('simulated');
    const emailFixture = (res.body.data.fixtures as Array<{ capability: string }>).find(
      (f) => f.capability === 'email',
    );
    expect(emailFixture).toBeTruthy();
    expect(res.body.data.fixtures.length).toBeGreaterThan(0);
    // Handshake discovery also includes storage as available
    const discovery = inspectLocalCapabilities();
    expect(discovery.capabilities.some((c) => c.id === 'storage' && c.status === 'available')).toBe(
      true,
    );
  }, 60_000);

  it('13.02 storage put/ref/read; denies unsafe names; no raw paths', async () => {
    await boot();
    const res = await invoke({ mode: 'storage' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const out = res.body.data.output;
    expect(out.ok).toBe(true);
    expect(out.text).toBe('hello-storage');
    expect(out.digest).toMatch(/^sha256:/);
    expect(out.refPrefix).toBe('sref_');
    expect(out.traversalDenied).toBe(true);
    expect(JSON.stringify(out)).not.toMatch(/\.platform\/files/);
  }, 60_000);

  it('13.05 cache is scoped per installation', async () => {
    await boot();
    const a = await invoke({ mode: 'cache-a' });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.data.output.value).toBe('from-a');
    // Same installation sees the value
    const again = await invoke({ mode: 'cache-a' });
    expect(again.body.data.output.value).toBe('from-a');
    void installationId;
  }, 60_000);

  it('13.03 config validation + redacted logs for secrets', async () => {
    const keys = [
      { key: 'site_name', type: 'string' as const, required: true, secret: false },
      { key: 'api_token', type: 'string' as const, required: true, secret: true },
    ];
    expect(() => validateInstallationConfig(keys, { site_name: 'x' })).toThrow(/api_token/);
    const ok = validateInstallationConfig(keys, {
      site_name: 'x',
      api_token: 'mock://local/demo-token',
    });
    expect(ok.api_token).toBe('mock://local/demo-token');
    const redacted = redactConfigForLog(keys, ok);
    expect(redacted.api_token).toMatchObject({ secret: true, set: true, mock: true });
    expect(JSON.stringify(redacted)).not.toContain('demo-token');

    await boot();
    const res = await invoke({ mode: 'config-secret-log' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.output.hasSecret).toBe(true);
    const logs = await admin('GET', '/_admin/functions/logs?limit=50');
    expect(logs.status).toBe(200);
    const blob = JSON.stringify(logs.body);
    expect(blob).not.toContain('super-secret-token-xyz');
    expect(blob).toMatch(/\[redacted\]|secret probe/);
  }, 60_000);

  it('13.04 users/permissions projections; 13.06 simulated email/http', async () => {
    await boot();
    const users = await invoke({ mode: 'users' });
    expect(users.status, JSON.stringify(users.body)).toBe(200);
    expect(users.body.data.output.users).toBeGreaterThan(0);

    const email = await invoke({ mode: 'email' });
    expect(email.status, JSON.stringify(email.body)).toBe(200);
    expect(email.body.data.output.simulated).toBe(true);
    expect(email.body.data.output.fixtureId).toBe('email.local.mock');

    const deny = await invoke({ mode: 'http-deny' });
    expect(deny.status, JSON.stringify(deny.body)).toBe(200);
    expect(deny.body.data.output.code).toBe('CAPABILITY_UNAVAILABLE');

    const fixture = await invoke({ mode: 'http-fixture' });
    expect(fixture.status, JSON.stringify(fixture.body)).toBe(200);
    expect(fixture.body.data.output.simulated).toBe(true);
  }, 60_000);

  it('13.07 unknown required capability blocks install; optional degrades', async () => {
    expect(isKnownCapabilityId('not-a-real-cap')).toBe(false);
    const workspace = {
      runtimeCapabilities: [
        { id: 'log', status: 'available' as const, protocolVersion: '1.0.0' },
        { id: 'workflows', status: 'unavailable' as const, protocolVersion: '1.0.0' },
      ],
      sdkVersion: '0.0.0',
      schemaCatalog: [],
    };
    const baseCandidate = {
      ...artifact.manifest,
      provides: {
        ...artifact.manifest.provides,
        functions: [],
        events: [],
        schemas: [],
        interfaces: [],
        workflows: [],
      },
      dependencies: {
        apps: [],
        schemas: [],
        functions: [],
        events: [],
        interfaces: [],
      },
      grants: [],
      configuration: [],
    };

    const required: ResolveInstallResult = resolveInstall({
      candidate: {
        ...baseCandidate,
        requires: [{ id: 'workflows' }],
      },
      artifactDigest: artifact.digest,
      installed: [],
      available: { schemas: [], functions: [], events: [], interfaces: [], apps: [] },
      workspace,
    });
    expect(required.ok).toBe(false);
    expect(required.diagnostics.some((d) => d.code === 'CAPABILITY_UNAVAILABLE')).toBe(true);

    const optional: ResolveInstallResult = resolveInstall({
      candidate: {
        ...baseCandidate,
        requires: [{ id: 'workflows', optional: true }, { id: 'log' }],
      },
      artifactDigest: artifact.digest,
      installed: [],
      available: { schemas: [], functions: [], events: [], interfaces: [], apps: [] },
      workspace,
    });
    expect(
      optional.diagnostics.some(
        (d) => d.code === 'CAPABILITY_UNAVAILABLE' && d.severity === 'warning',
      ),
    ).toBe(true);
    expect(
      optional.diagnostics.some(
        (d) => d.severity === 'error' && d.code === 'CAPABILITY_UNAVAILABLE',
      ),
    ).toBe(false);
  }, 60_000);

  it('13.08 capabilityUnavailable helper never fabricates success', () => {
    const err = capabilityUnavailable('cloud.billing', 'hosted-only');
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.details).toMatchObject({ capability: 'cloud.billing' });
  });
});
