import { describe, expect, it } from 'vitest';
import { newId } from '@meitheal/contracts';
import {
  createControllableClockFixture,
  createFixtureRuntime,
  createHttpFixture,
  TestClock,
  testScope,
} from '../src/index.js';

describe('@meitheal/testkit fixtures', () => {
  it('createFixtureRuntime echoes via in-process transport', async () => {
    const { transport } = createFixtureRuntime({ scope: testScope() });
    const hs = await transport.handshake({
      sdk: { name: 'testkit', version: '0.0.0' },
      protocol: '^1.0.0',
    });
    expect(hs.ok).toBe(true);
    if (!hs.ok) return;
    const res = await transport.invoke({
      protocolVersion: hs.value.protocolVersion,
      correlationId: newId('cor'),
      target: { kind: 'function', id: 'fixture.echo' },
      input: { a: 1 },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.output).toEqual({ a: 1 });
  });

  it('controllable clock and TestClock advance explicitly', () => {
    const clock = createControllableClockFixture(new Date(0));
    expect(clock.now().toISOString()).toBe('1970-01-01T00:00:00.000Z');
    clock.advance(1000);
    expect(clock.now().getTime()).toBe(1000);
    const tc = new TestClock(0);
    expect(tc.advance(5)).toBe(5);
  });

  it('http fixture denies unknown URLs with CAPABILITY_UNAVAILABLE', () => {
    const http = createHttpFixture();
    expect(() => http.request({ method: 'GET', url: 'https://evil.example/' })).toThrow(
      /CAPABILITY_UNAVAILABLE|unavailable/,
    );
  });
});
