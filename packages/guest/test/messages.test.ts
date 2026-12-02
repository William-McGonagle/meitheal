import { describe, expect, it } from 'vitest';
import {
  GUEST_BRIDGE_CHANNEL,
  GUEST_BRIDGE_VERSION,
  guestMsg,
  hostMsg,
  parseGuestToHost,
  parseHostToGuest,
} from '../src/index.js';

describe('guest-bridge messages', () => {
  it('round-trips guest ready / invoke', () => {
    const ready = guestMsg('ready', {});
    expect(parseGuestToHost(ready)?.type).toBe('ready');
    expect(ready.channel).toBe(GUEST_BRIDGE_CHANNEL);
    expect(ready.version).toBe(GUEST_BRIDGE_VERSION);

    const invoke = guestMsg('invoke', {
      correlationId: 'c1',
      contractId: 'crm.customers.list',
      input: { limit: 10 },
    });
    expect(parseGuestToHost(invoke)).toEqual(invoke);
  });

  it('rejects foreign channel and open redirects', () => {
    expect(
      parseGuestToHost({ channel: 'other', version: GUEST_BRIDGE_VERSION, type: 'ready' }),
    ).toBe(undefined);
    expect(
      parseGuestToHost({
        channel: GUEST_BRIDGE_CHANNEL,
        version: GUEST_BRIDGE_VERSION,
        type: 'navigate',
        route: 'https://evil.example/',
      }),
    ).toBe(undefined);
  });

  it('round-trips host init / invokeResult', () => {
    const init = hostMsg('init', {
      appId: 'crm',
      viewId: 'crm.customers.list',
      params: { q: 'a' },
    });
    expect(parseHostToGuest(init)).toEqual(init);
    const ok = hostMsg('invokeOk', { correlationId: 'c1', output: { rows: [] } });
    expect(parseHostToGuest(ok)).toEqual(ok);
    const fail = hostMsg('invokeErr', {
      correlationId: 'c1',
      error: { code: 'PERMISSION_DENIED', message: 'nope' },
    });
    expect(parseHostToGuest(fail)).toEqual(fail);
  });

  it('round-trips contributions catalog, slotProps, and slotCallback', () => {
    const init = hostMsg('init', {
      appId: 'crm',
      viewId: 'crm.customer.page',
      contributions: {
        sidebar: [
          {
            appId: 'customer-notes',
            viewId: 'notes.panel',
            guestUrl: 'http://127.0.0.1:9/apps/customer-notes/1.0.0/index.html',
            title: 'Notes',
            order: 10,
          },
        ],
      },
    });
    expect(parseHostToGuest(init)).toEqual(init);

    const props = hostMsg('slotProps', {
      props: { customerId: 'c1' },
      callbacks: ['onNoteAdded'],
    });
    expect(parseHostToGuest(props)).toEqual(props);

    const cb = guestMsg('slotCallback', {
      correlationId: 'cb1',
      callbackId: 'onNoteAdded',
      args: [{ id: 'n1' }],
    });
    expect(parseGuestToHost(cb)).toEqual(cb);

    const cbOk = hostMsg('slotCallbackResult', { correlationId: 'cb1', ok: true, result: null });
    expect(parseHostToGuest(cbOk)).toEqual(cbOk);
  });
});
