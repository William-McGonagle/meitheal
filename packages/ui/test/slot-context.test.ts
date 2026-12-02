import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  Box,
  Heading,
  Slot,
  Text,
  createViewSession,
  defineView,
  parseEffects,
  slotIdOfNode,
} from '../src/index.js';
import { cor, pin } from './helpers.js';

describe('Slot', () => {
  it('is a Box with a reserved id and optional fallback children', () => {
    const node = Slot('sidebar', { fallback: Text({ id: 'none', content: 'No panels' }) });
    expect(node.type).toBe('Box');
    expect(node.id).toBe('slot-sidebar');
    expect(node.children).toHaveLength(1);
    expect(slotIdOfNode(node)).toBe('sidebar');
    expect(slotIdOfNode(Box({ id: 'other' }))).toBeUndefined();
  });

  it('rejects malformed slot ids', () => {
    expect(() => Slot('Bad Id')).toThrow();
    expect(() => Slot('')).toThrow();
    expect(() => Slot('x'.repeat(80))).toThrow();
  });
});

describe('view context + hostAction effect', () => {
  const view = defineView({
    id: 'crm.account',
    version: '1.0.0',
    initialState: { accountId: '', title: 'Account' },
    initialize: (context, base) => ({
      ...base,
      accountId: typeof context['accountId'] === 'string' ? context['accountId'] : '',
    }),
    actions: { noop: { payload: z.object({}).optional(), handler: (state) => ({ state }) } },
    render: (state) =>
      Box({
        id: 'root',
        children: [Heading({ id: 'h', content: `Account ${state.accountId}` }), Slot('sidebar')],
      }),
  });

  it('feeds the mount context into initial state', () => {
    const session = createViewSession(view, {
      sessionId: 'uis_a',
      pinned: pin(),
      context: { accountId: 'acme' },
    });
    const mounted = session.mount(cor());
    expect(mounted.type).toBe('render');
    expect(JSON.stringify(mounted)).toContain('Account acme');
  });

  it('defaults to base state without context', () => {
    const session = createViewSession(view, { sessionId: 'uis_b', pinned: pin() });
    session.mount(cor());
    expect(session.state().accountId).toBe('');
  });

  it('rejects pollution keys in context', () => {
    expect(() =>
      createViewSession(view, {
        sessionId: 'uis_c',
        pinned: pin(),
        context: JSON.parse('{"__proto__": {"x": 1}}'),
      }),
    ).toThrow();
  });

  it('parses a bounded hostAction effect and rejects extras', () => {
    expect(
      parseEffects([{ kind: 'hostAction', actionId: 'refresh', args: { force: true } }]),
    ).toEqual([{ kind: 'hostAction', actionId: 'refresh', args: { force: true } }]);
    expect(() => parseEffects([{ kind: 'hostAction', actionId: 'Refresh' }])).toThrow();
    expect(() =>
      parseEffects([{ kind: 'hostAction', actionId: 'x', handler: 'alert(1)' }]),
    ).toThrow();
  });
});
