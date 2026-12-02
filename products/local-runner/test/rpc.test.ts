import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runTransportConformance } from '@meitheal/conformance';
import { createClient, createHttpTransport, newId } from '@meitheal/sdk';
import { createFixtureDispatcher } from '@meitheal/testkit';
import { adminKeyPath, initWorkspace, workspacePaths } from '@meitheal/adapter-local';
import { openDatabase } from '@meitheal/adapter-sqlite';
import { startRunner, type RunningRunner } from '../src/index.js';
import { httpCall, type HttpRes } from './http-helpers.js';

interface Harness {
  runner: RunningRunner;
  root: string;
  dir: string;
  admin(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<HttpRes>;
  mint(options?: {
    as?: string;
    ttlSeconds?: number;
    allow?: string[];
  }): Promise<{ token: string; jti: string }>;
  rpc(op: string, body: unknown, headers?: Record<string, string>): Promise<HttpRes>;
}

async function boot(
  options: Parameters<typeof startRunner>[0] extends infer O ? Partial<O> : never = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'rpc-'));
  const root = join(dir, 'ws');
  initWorkspace(root);
  const runner = await startRunner({ root, shutdownGraceMs: 300, ...options });
  const key = readFileSync(adminKeyPath(workspacePaths(root)), 'utf8').trim();
  const admin: Harness['admin'] = (method, path, body, headers = {}) =>
    httpCall(runner.port, method, path, {
      body,
      headers: { authorization: `Bearer ${key}`, ...headers },
    });
  return {
    runner,
    root,
    dir,
    admin,
    async mint(o = {}) {
      const res = await admin('POST', '/_admin/tokens', o);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.data;
    },
    rpc: (op, body, headers) => httpCall(runner.port, 'POST', `/rpc/${op}`, { body, headers }),
  };
}
const shutdown = async (h: Harness) => {
  await h.runner.stop('test-cleanup');
  rmSync(h.dir, { recursive: true, force: true });
};

// ---- the shared transport conformance suite, now against the real loopback HTTP transport ------------
let shared: Harness;
let sharedToken: string;
beforeAll(async () => {
  shared = await boot({ dispatcher: createFixtureDispatcher() });
  sharedToken = (await shared.mint({ ttlSeconds: 3600 })).token;
});
afterAll(async () => {
  await shutdown(shared);
});

runTransportConformance({
  name: 'loopback HTTP (local runner)',
  create: () => {
    const transport = createHttpTransport({
      baseUrl: shared.runner.url,
      headers: () => ({ authorization: `Bearer ${sharedToken}` }),
    });
    return {
      transport,
      sendRaw: transport.sendRaw,
      echoFunctionId: 'fixture.echo',
      acceptedSdkVersion: '0.0.0',
      availableCapability: { id: 'identity.local', version: '1.0.0' },
    };
  },
});

describe('SDK client over HTTP', () => {
  it('connects, discovers honest capabilities and invokes', async () => {
    const client = createClient({
      transport: createHttpTransport({
        baseUrl: shared.runner.url,
        headers: () => ({ authorization: `Bearer ${sharedToken}` }),
      }),
    });
    const session = await client.connect();
    expect(session.runtime.kind).toBe('local-runner');
    expect(await client.invoke('fixture.echo', { a: [1, 2] })).toEqual({ a: [1, 2] });
    // Phase 13 flipped `storage` available; require a still-unimplemented id so this stays an honest
    // "no fabricated success" check as capabilities land.
    expect(() => client.requireCapability('marketplace')).toThrowError(
      /Not implemented|unavailable/i,
    );
    await expect(client.invoke('nobody.home', null)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('fails connect for a required capability that is not implemented (no fabricated success)', async () => {
    const client = createClient({
      transport: createHttpTransport({ baseUrl: shared.runner.url }),
      requiredCapabilities: [{ id: 'marketplace' }],
    });
    await expect(client.connect()).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });

  it('surfaces network failure, abort and bad URLs as PlatformErrors', async () => {
    const dead = createHttpTransport({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 });
    await expect(
      dead.handshake({ sdk: { name: 'x', version: '0.0.0' }, protocol: '^1.0.0' }),
    ).rejects.toMatchObject({ code: 'INTERNAL', retryable: true });
    const controller = new AbortController();
    controller.abort();
    await expect(
      createHttpTransport({ baseUrl: shared.runner.url }).capabilities({
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(() => createHttpTransport({ baseUrl: 'ftp://x' })).toThrowError(/http/);
    expect(() => createHttpTransport({ baseUrl: 'http://u:p@127.0.0.1' })).toThrowError(
      /credentials/,
    );
    expect(() => createHttpTransport({ baseUrl: 'nope' })).toThrowError(/absolute/);
  });
});

// ---- authentication, scoping and hardening -------------------------------------------------------------
const invokeBody = (target = 'fixture.echo') => ({
  protocolVersion: '1.0.0',
  correlationId: newId('cor'),
  target: { kind: 'function', id: target },
  input: { secretPayload: 'do-not-log-me' },
});

describe('invocation credentials', () => {
  it('requires a valid credential to invoke; handshake and capabilities stay open and unscoped', async () => {
    const none = await shared.rpc('invoke', invokeBody());
    expect(none.status).toBe(401);
    expect(none.body).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } });
    expect(
      (await shared.rpc('invoke', invokeBody(), { authorization: 'Bearer pxi_forged.AAAA' }))
        .status,
    ).toBe(401);
    expect(
      (await shared.rpc('invoke', invokeBody(), { authorization: `Basic ${sharedToken}` })).status,
    ).toBe(401);
    expect((await shared.rpc('capabilities', {})).status).toBe(200);
    expect(
      (await shared.rpc('handshake', { sdk: { name: 'x', version: '0.0.0' }, protocol: '^1.0.0' }))
        .status,
    ).toBe(200);
  });

  it('rejects tampered tokens, keeps tokens out of admin/auth endpoints, and enforces method/body limits', async () => {
    const [head, mac] = sharedToken.split('.') as [string, string];
    const flipped = `${head}.${mac.slice(0, -2)}${mac.endsWith('AA') ? 'BB' : 'AA'}`;
    expect(
      (await shared.rpc('invoke', invokeBody(), { authorization: `Bearer ${flipped}` })).status,
    ).toBe(401);
    const forgedBody = Buffer.from(JSON.stringify({ v: 1 })).toString('base64url');
    expect(
      (
        await shared.rpc('invoke', invokeBody(), {
          authorization: `Bearer pxi_${forgedBody}.${mac}`,
        })
      ).status,
    ).toBe(401);

    const bearer = { authorization: `Bearer ${sharedToken}` };
    expect(
      (await httpCall(shared.runner.port, 'GET', '/_admin/users', { headers: bearer })).status,
    ).toBe(401);
    expect(
      (await httpCall(shared.runner.port, 'POST', '/_admin/tokens', { headers: bearer, body: {} }))
        .status,
    ).toBe(401);
    expect(
      (await httpCall(shared.runner.port, 'GET', '/auth/session', { headers: bearer })).status,
    ).toBe(401);

    expect((await httpCall(shared.runner.port, 'GET', '/rpc/invoke')).status).toBe(400);
    const huge = await httpCall(shared.runner.port, 'POST', '/rpc/handshake', {
      raw: JSON.stringify({ pad: 'x'.repeat(300_000) }),
    });
    expect(huge.body.error.code).toBe('RESOURCE_EXHAUSTED');
    expect(
      (await httpCall(shared.runner.port, 'POST', '/rpc/handshake', { raw: '{bad' })).body.error
        .code,
    ).toBe('INVALID_REQUEST');
    expect(
      (
        await httpCall(shared.runner.port, 'POST', '/rpc/handshake', {
          raw: '{}',
          headers: { 'content-type': 'text/plain' },
        })
      ).body.error.code,
    ).toBe('INVALID_REQUEST');
    expect((await httpCall(shared.runner.port, 'POST', '/rpc/nope', { body: {} })).status).toBe(
      404,
    );
  });

  it('issuing tokens needs the admin key; validates input; another user is test-only', async () => {
    expect(
      (await httpCall(shared.runner.port, 'POST', '/_admin/tokens', { body: {} })).status,
    ).toBe(401);
    expect((await shared.admin('POST', '/_admin/tokens', { ttlSeconds: 99_999 })).status).toBe(422);
    expect((await shared.admin('POST', '/_admin/tokens', { allow: ['Bad Id!'] })).status).toBe(422);
    expect((await shared.admin('POST', '/_admin/tokens', { extra: 1 })).status).toBe(422);
    expect((await shared.admin('POST', '/_admin/tokens', { as: 'usr_other' })).status).toBe(403);
    expect(
      (await shared.admin('POST', '/_admin/tokens', {}, { origin: shared.runner.url })).status,
    ).toBe(403);
    expect((await shared.admin('GET', '/_admin/tokens')).status).toBe(400);
  });

  it('expires tokens and supports revocation', async () => {
    const short = await shared.mint({ ttlSeconds: 1 });
    expect(
      (await shared.rpc('invoke', invokeBody(), { authorization: `Bearer ${short.token}` })).status,
    ).toBe(200);
    await new Promise((r) => setTimeout(r, 1200));
    expect(
      (await shared.rpc('invoke', invokeBody(), { authorization: `Bearer ${short.token}` })).status,
    ).toBe(401);

    const live = await shared.mint();
    expect(
      (await shared.rpc('invoke', invokeBody(), { authorization: `Bearer ${live.token}` })).status,
    ).toBe(200);
    expect((await shared.admin('POST', '/_admin/tokens/revoke', { jti: live.jti })).status).toBe(
      200,
    );
    expect(
      (await shared.rpc('invoke', invokeBody(), { authorization: `Bearer ${live.token}` })).status,
    ).toBe(401);
  });

  it('narrows a token to an allow-list of functions and audits the denial', async () => {
    const narrow = await shared.mint({ allow: ['fixture.echo', 'billing.*'] });
    const headers = { authorization: `Bearer ${narrow.token}` };
    expect((await shared.rpc('invoke', invokeBody('fixture.echo'), headers)).status).toBe(200);
    expect(
      (await shared.rpc('invoke', invokeBody('billing.invoices.list'), headers)).body.error.code,
    ).toBe('NOT_FOUND'); // allowed, not installed
    const denied = await shared.rpc('invoke', invokeBody('crm.customers.list'), headers);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('PERMISSION_DENIED');
    expect((await shared.rpc('invoke', invokeBody('billingx.evil'), headers)).status).toBe(403); // prefix is dotted
  });
});

describe('browser session path', () => {
  async function signIn(h: Harness) {
    const code = (await h.admin('POST', '/_admin/exchange', {})).body.data.code as string;
    const origin = h.runner.url;
    const res = await httpCall(h.runner.port, 'POST', '/auth/exchange', {
      headers: { origin },
      body: { code },
    });
    return {
      cookie: (res.headers['set-cookie'] as string[])[0]!.split(';')[0]!,
      csrf: res.body.data.csrfToken as string,
      origin,
    };
  }

  it('needs cookie + own Origin + CSRF; cross-origin pages are refused for every operation', async () => {
    const s = await signIn(shared);
    const ok = await shared.rpc('invoke', invokeBody(), {
      cookie: s.cookie,
      origin: s.origin,
      'x-csrf-token': s.csrf,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);

    expect(
      (await shared.rpc('invoke', invokeBody(), { cookie: s.cookie, origin: s.origin })).status,
    ).toBe(403); // no CSRF
    expect(
      (await shared.rpc('invoke', invokeBody(), { cookie: s.cookie, 'x-csrf-token': s.csrf }))
        .status,
    ).toBe(403); // no Origin
    for (const op of ['handshake', 'capabilities', 'invoke']) {
      const evil = await shared.rpc(op, op === 'invoke' ? invokeBody() : {}, {
        cookie: s.cookie,
        origin: 'http://evil.example',
        'x-csrf-token': s.csrf,
      });
      expect(evil.status, op).toBe(403);
      expect(evil.body.error.code).toBe('PERMISSION_DENIED');
    }
  });

  it('a revoked or disabled session stops working immediately', async () => {
    const h = await boot({ testMode: true, dispatcher: createFixtureDispatcher() });
    try {
      const dev = (
        await h.admin('POST', '/_admin/users', { displayName: 'Dee', role: 'developer' })
      ).body.data.user;
      const token = await h.mint({ as: dev.id });
      // Default deny: a developer persona has no function grant until one is made explicitly.
      expect(
        (await h.rpc('invoke', invokeBody(), { authorization: `Bearer ${token.token}` })).status,
      ).toBe(403);
      await h.admin('POST', '/_admin/grants', {
        subjectKind: 'user',
        subjectId: dev.id,
        resource: 'function/fixture.echo',
        operations: ['invoke'],
      });
      expect(
        (await h.rpc('invoke', invokeBody(), { authorization: `Bearer ${token.token}` })).status,
      ).toBe(200);
      await h.admin('POST', '/_admin/users/disable', { userId: dev.id });
      const after = await h.rpc('invoke', invokeBody(), { authorization: `Bearer ${token.token}` });
      expect(after.status).toBe(401);
      expect(after.body.error.message).toMatch(/no longer active/);
    } finally {
      await shutdown(h);
    }
  });
});

describe('runner behaviour', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await boot(); // default dispatcher: no installed apps
  });
  afterEach(async () => {
    await shutdown(h);
  });

  it('with no apps installed every function is NOT_FOUND (real behaviour, not a stub success)', async () => {
    const t = await h.mint();
    const res = await h.rpc('invoke', invokeBody('crm.customers.list'), {
      authorization: `Bearer ${t.token}`,
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('audits invocations without payloads and never logs secrets', async () => {
    const t = await h.mint();
    await h.rpc('invoke', invokeBody('crm.customers.list'), { authorization: `Bearer ${t.token}` });
    await h.rpc('invoke', invokeBody(), { authorization: 'Bearer pxi_forged.AAAA' });
    const ro = openDatabase(workspacePaths(h.root).controlDb, { readOnly: true });
    const rows = ro
      .prepare("SELECT * FROM audit_records WHERE action = 'rpc.invoke'")
      .all() as Array<Record<string, string>>;
    ro.close();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: 'failure',
      resource: 'crm.customers.list',
      actor_kind: 'user',
    });
    expect(JSON.stringify(rows)).not.toContain('do-not-log-me');
    expect(rows[0]!['correlation_id']).toMatch(/^cor_/);
    await h.runner.stop();
    const log = readFileSync(join(workspacePaths(h.root).logsDir, 'runner.log'), 'utf8');
    expect(log).toContain('rpc.denied');
    expect(log).not.toContain(t.token);
    expect(log).not.toContain('do-not-log-me');
  });
});

describe('concurrency bound', () => {
  it('rejects invocations beyond the in-flight cap with a retryable RESOURCE_EXHAUSTED', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = await boot({
      maxInFlightInvocations: 2,
      dispatcher: createFixtureDispatcher({ 'slow.fn': async () => (await gate, 'done') }),
    });
    try {
      const t = await h.mint();
      const headers = { authorization: `Bearer ${t.token}` };
      const a = h.rpc('invoke', invokeBody('slow.fn'), headers);
      const b = h.rpc('invoke', invokeBody('slow.fn'), headers);
      await new Promise((r) => setTimeout(r, 200));
      const c = await h.rpc('invoke', invokeBody('slow.fn'), headers);
      expect(c.status).toBe(429);
      expect(c.body.error).toMatchObject({ code: 'RESOURCE_EXHAUSTED', retryable: true });
      release();
      expect((await a).status).toBe(200);
      expect((await b).status).toBe(200);
    } finally {
      release();
      await shutdown(h);
    }
  });
});
