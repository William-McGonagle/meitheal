import { describe, expect, it } from 'vitest';
import { createClient, PlatformError, SDK_VERSION } from '@meitheal/sdk';
import {
  createFixtureDispatcher,
  createFixtureRuntime,
  fixtureCapabilities,
} from '@meitheal/testkit';
import { readFileSync } from 'node:fs';

describe('PlatformClient', () => {
  it('SDK_VERSION matches package.json', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../../packages/sdk/package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    expect(SDK_VERSION).toBe(pkg.version);
  });

  it('connects, invokes and returns output', async () => {
    const { transport } = createFixtureRuntime();
    const client = createClient({ transport });
    await client.connect();
    expect(await client.invoke('fixture.echo', { a: 1 })).toEqual({ a: 1 });
  });

  it('refuses to invoke before connect', async () => {
    const { transport } = createFixtureRuntime();
    await expect(createClient({ transport }).invoke('fixture.echo', null)).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
  });

  it('fails connect when a required capability is unavailable', async () => {
    const { transport } = createFixtureRuntime();
    const client = createClient({ transport, requiredCapabilities: [{ id: 'email' }] });
    await expect(client.connect()).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });

  it('treats simulated capabilities as unavailable unless opted in', async () => {
    const { transport } = createFixtureRuntime({
      capabilities: fixtureCapabilities([
        { id: 'email', version: '1.0.0', status: 'simulated', reason: 'test adapter' },
      ]),
    });
    const client = createClient({ transport });
    await client.connect();
    expect(() => client.requireCapability('email')).toThrow(PlatformError);
  });

  it('rejects an incompatible runtime protocol clearly', async () => {
    const { transport } = createFixtureRuntime({
      server: {
        runtime: { kind: 'hosted', version: '2.0.0' },
        protocolVersions: ['2.0.0'],
        sdkRange: '*',
      },
    });
    await expect(createClient({ transport }).connect()).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL',
    });
  });

  it('surfaces function errors as structured PlatformError without leaking internals', async () => {
    const { transport } = createFixtureRuntime({
      dispatcher: createFixtureDispatcher({
        'fixture.boom': () => {
          throw new Error('secret /Users/x/db.sqlite');
        },
        'fixture.denied': () => {
          throw new PlatformError('PERMISSION_DENIED', 'nope');
        },
      }),
    });
    const client = createClient({ transport });
    await client.connect();
    await expect(client.invoke('fixture.boom', null)).rejects.toMatchObject({
      code: 'INTERNAL',
      message: 'Internal error',
    });
    await expect(client.invoke('fixture.denied', null)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it('enforces deadlines', async () => {
    const { transport } = createFixtureRuntime({
      dispatcher: createFixtureDispatcher({ 'fixture.slow': () => new Promise(() => undefined) }),
    });
    const client = createClient({ transport });
    await client.connect();
    await expect(client.invoke('fixture.slow', null, { deadlineMs: 20 })).rejects.toMatchObject({
      code: 'DEADLINE_EXCEEDED',
      retryable: true,
    });
  });
});
