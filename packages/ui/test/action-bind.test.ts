import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import { z } from 'zod';
import {
  action,
  bind,
  readBoundValue,
  writeBoundValue,
  looksLikeMarkup,
  parseEffects,
  ui,
} from '../src/index.js';

describe('action()', () => {
  it('creates typed refs', () => {
    const save = action('form.save', z.object({ id: z.string() }));
    expect(save.id).toBe('form.save');
    expect(save.ref({ id: 'x' })).toEqual({ action: 'form.save', args: { id: 'x' } });
    expect(save.ref()).toEqual({ action: 'form.save' });
  });

  it('rejects bad args', () => {
    const save = action('form.save', z.object({ id: z.string() }));
    expect(() => save.ref({ id: 1 } as never)).toThrow(PlatformError);
  });

  it('builds refs without args', () => {
    const ping = action('ping', z.undefined());
    expect(ping.ref()).toEqual({ action: 'ping' });
  });

  it('ui.action mirrors action', () => {
    const a = ui.action('x.y', z.undefined());
    expect(a.id).toBe('x.y');
  });
});

describe('bind()', () => {
  it('maps field names to paths', () => {
    expect(bind('email')).toEqual({ name: 'email', path: 'email' });
    expect(bind('email', 'profile.email')).toEqual({ name: 'email', path: 'profile.email' });
  });

  it('reads and writes nested state immutably', () => {
    const state = { profile: { email: 'a' }, other: 1 };
    const b = bind('email', 'profile.email');
    expect(readBoundValue(state, b)).toBe('a');
    const next = writeBoundValue(state, b, 'b');
    expect(next.profile.email).toBe('b');
    expect(state.profile.email).toBe('a');
    expect(next.other).toBe(1);
  });

  it('rejects pollution path segments on write', () => {
    expect(() =>
      writeBoundValue({ a: 1 }, { name: 'a', path: 'constructor.prototype' }, 1),
    ).toThrow(PlatformError);
  });
});

describe('looksLikeMarkup / effects', () => {
  it('detects markup', () => {
    expect(looksLikeMarkup('<script>')).toBe(true);
    expect(looksLikeMarkup('hello')).toBe(false);
    expect(looksLikeMarkup('onclick=x')).toBe(true);
  });

  it('parses effect shapes', () => {
    expect(
      parseEffects([
        { kind: 'navigate', to: '/x' },
        { kind: 'toast', message: 'ok', tone: 'info' },
        { kind: 'invoke', contractId: 'a.b', input: {}, onResult: 'done' },
      ]),
    ).toHaveLength(3);
  });

  it('rejects bad effects', () => {
    expect(() => parseEffects([{ kind: 'navigate', to: 'javascript:x' }])).toThrow();
    expect(() => parseEffects({ kind: 'navigate', to: '/x' })).toThrow();
  });
});
