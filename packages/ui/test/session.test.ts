import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import { applyPatch, validateUiTree } from '@meitheal/ui-protocol';
import { z } from 'zod';
import {
  Box,
  Button,
  Form,
  Heading,
  Table,
  Text,
  TextInput,
  bind,
  createViewSession,
  defineView,
  type Clock,
} from '../src/index.js';
import { cor, pin } from './helpers.js';

function mutableClock(start = 1_000_000): Clock & { advance(ms: number): void; t: number } {
  const c = {
    t: start,
    now: () => c.t,
    advance(ms: number) {
      c.t += ms;
    },
  };
  return c;
}

const jsonBag = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));

describe('defineView + createViewSession', () => {
  const view = defineView({
    id: 'demo.form',
    version: '1.0.0',
    initialState: { email: '', status: 'idle' as string, rows: [{ key: '1', name: 'Ada' }] },
    actions: {
      submit: {
        payload: jsonBag,
        handler: (state, payload: Record<string, string | number | boolean | null>) => {
          const email = typeof payload['email'] === 'string' ? payload['email'] : state.email;
          return {
            state: { ...state, email, status: 'submitted' },
            effects: [
              {
                kind: 'invoke' as const,
                contractId: 'crm.save',
                input: { email },
                onResult: 'result' as const,
              },
            ],
          };
        },
      },
      result: {
        payload: z.object({ ok: z.boolean() }),
        handler: (state, payload: { ok: boolean }) => ({
          state: { ...state, status: payload.ok ? 'saved' : 'error' },
          effects: [
            {
              kind: 'toast' as const,
              message: payload.ok ? 'Saved' : 'Failed',
              tone: 'success' as const,
            },
          ],
        }),
      },
      rename: {
        payload: z.object({ name: z.string() }),
        handler: (state, payload: { name: string }) => ({
          state: {
            ...state,
            rows: state.rows.map((r, i) => (i === 0 ? { ...r, name: payload.name } : r)),
          },
        }),
      },
      go: {
        payload: z.undefined(),
        handler: (state) => ({
          state,
          effects: [{ kind: 'navigate' as const, to: '/home' }],
        }),
      },
    },
    render: (state) =>
      Box({
        id: 'root',
        children: [
          Heading({ id: 'h', content: `Status: ${state.status}` }),
          Form({
            id: 'form',
            onSubmit: { action: 'submit' },
            children: [
              TextInput({
                id: 'email',
                ...bind('email'),
                label: 'Email',
                value: state.email,
              }),
              Button({ id: 'btn', label: 'Save', onClick: { action: 'submit' } }),
            ],
          }),
          Table({
            id: 'tbl',
            caption: 'People',
            columns: [{ key: 'name', header: 'Name' }],
            rows: state.rows,
          }),
          Text({ id: 'hint', content: state.email.length === 0 ? 'empty' : state.email }),
        ],
      }),
  });

  it('mounts with sequence 0 and a valid tree', () => {
    const session = createViewSession(view, { sessionId: 'sess_1', pinned: pin() });
    const mounted = session.mount(cor());
    expect(mounted.type).toBe('render');
    if (mounted.type !== 'render') return;
    expect(mounted.stateVersion).toBe(0);
    expect(
      validateUiTree(mounted.tree, {
        declaredActions: view.actionIds,
        skipSerializedSize: true,
      }).ok,
    ).toBe(true);
    expect(session.status()).toBe('mounted');
  });

  it('form binding → submit → effect → result → patch', () => {
    const session = createViewSession(view, { sessionId: 'sess_2', pinned: pin() });
    const m = session.mount(cor());
    expect(m.type).toBe('render');
    if (m.type !== 'render') return;

    const c1 = cor();
    const typed = session.inputChange({
      correlationId: c1,
      nodeId: 'email',
      name: 'email',
      value: 'ada@example.com',
      stateVersion: 0,
    });
    expect(typed.type).toBe('patch');
    if (typed.type !== 'patch') return;
    expect(typed.stateVersion).toBe(1);
    expect(session.state().email).toBe('ada@example.com');

    const c2 = cor();
    const submitted = session.dispatch({
      correlationId: c2,
      actionId: 'submit',
      formState: { email: 'ada@example.com' },
      stateVersion: 1,
    });
    expect(submitted.type).toBe('patch');
    if (submitted.type !== 'patch') return;
    expect(submitted.effects).toEqual([
      {
        kind: 'invoke',
        contractId: 'crm.save',
        input: { email: 'ada@example.com' },
        onResult: 'result',
      },
    ]);
    expect(session.state().status).toBe('submitted');

    const c3 = cor();
    const result = session.dispatch({
      correlationId: c3,
      actionId: 'result',
      args: { ok: true },
      stateVersion: 2,
    });
    expect(result.type).toBe('patch');
    if (result.type !== 'patch') return;
    expect(result.effects[0]).toMatchObject({ kind: 'toast', message: 'Saved' });
    expect(session.state().status).toBe('saved');
    expect(result.patch.ops.length).toBeGreaterThan(0);
  });

  it('replays the same correlationId without re-running the handler', () => {
    let runs = 0;
    const counting = defineView({
      id: 'count.view',
      version: '1.0.0',
      initialState: { n: 0 },
      actions: {
        bump: {
          payload: z.undefined(),
          handler: (state) => {
            runs += 1;
            return { state: { n: state.n + 1 } };
          },
        },
      },
      render: (state) => Text({ id: 'root', content: String(state.n) }),
    });
    const s = createViewSession(counting, { sessionId: 'sess_3b', pinned: pin() });
    s.mount(cor());
    const id = cor();
    const first = s.dispatch({ correlationId: id, actionId: 'bump', stateVersion: 0 });
    const second = s.dispatch({ correlationId: id, actionId: 'bump', stateVersion: 0 });
    expect(first.type).toBe('patch');
    expect(second.type).toBe('patch');
    if (first.type === 'patch' && second.type === 'patch') {
      expect(second.replayed).toBe(true);
      expect(second.patch).toEqual(first.patch);
      expect(second.stateVersion).toBe(first.stateVersion);
    }
    expect(runs).toBe(1);
    expect(s.state().n).toBe(1);
  });

  it('stale sequence returns resync snapshot', () => {
    const session = createViewSession(view, { sessionId: 'sess_4', pinned: pin() });
    session.mount(cor());
    session.dispatch({
      correlationId: cor(),
      actionId: 'go',
      stateVersion: 0,
    });
    const stale = session.dispatch({
      correlationId: cor(),
      actionId: 'go',
      stateVersion: 0,
    });
    expect(stale.type).toBe('resync');
    if (stale.type !== 'resync') return;
    expect(stale.reason).toBe('stale');
    expect(stale.stateVersion).toBe(1);
    expect(stale.tree).toBeDefined();
  });

  it('expiry blocks dispatch', () => {
    const clock = mutableClock();
    const session = createViewSession(view, {
      sessionId: 'sess_5',
      pinned: pin(),
      ttlMs: 1000,
      clock,
    });
    session.mount(cor());
    clock.advance(2000);
    const out = session.dispatch({
      correlationId: cor(),
      actionId: 'go',
      stateVersion: 0,
    });
    expect(out.type).toBe('error');
    if (out.type !== 'error') return;
    expect(out.error.code).toBe('DEADLINE_EXCEEDED');
    expect(session.status()).toBe('expired');
  });

  it('unmount prevents further dispatch', () => {
    const session = createViewSession(view, { sessionId: 'sess_6', pinned: pin() });
    session.mount(cor());
    session.unmount(cor());
    const out = session.dispatch({
      correlationId: cor(),
      actionId: 'go',
      stateVersion: 0,
    });
    expect(out.type).toBe('error');
  });

  it('malformed action messages error', () => {
    const session = createViewSession(view, { sessionId: 'sess_7', pinned: pin() });
    session.mount(cor());
    const out = session.dispatch({
      correlationId: 'not-a-cor',
      actionId: 'go',
      stateVersion: 0,
    });
    expect(out.type).toBe('error');
  });

  it('prototype pollution keys in args are rejected', () => {
    const session = createViewSession(view, { sessionId: 'sess_8', pinned: pin() });
    session.mount(cor());
    const out = session.dispatch({
      correlationId: cor(),
      actionId: 'submit',
      args: JSON.parse('{"email":"x","__proto__":{"x":1}}') as never,
      stateVersion: 0,
    });
    expect(out.type).toBe('error');
  });

  it('unknown action id errors', () => {
    const session = createViewSession(view, { sessionId: 'sess_9', pinned: pin() });
    session.mount(cor());
    const out = session.dispatch({
      correlationId: cor(),
      actionId: 'nope',
      stateVersion: 0,
    });
    expect(out.type).toBe('error');
    if (out.type !== 'error') return;
    expect(out.error.code).toBe('NOT_FOUND');
  });

  it('payload validation failure', () => {
    const session = createViewSession(view, { sessionId: 'sess_10', pinned: pin() });
    session.mount(cor());
    const out = session.dispatch({
      correlationId: cor(),
      actionId: 'result',
      args: { ok: 'yes' } as never,
      stateVersion: 0,
    });
    expect(out.type).toBe('error');
  });

  it('keyed table update produces minimal patch applied cleanly', () => {
    const session = createViewSession(view, { sessionId: 'sess_11', pinned: pin() });
    const mounted = session.mount(cor());
    expect(mounted.type).toBe('render');
    if (mounted.type !== 'render') return;
    const result = session.dispatch({
      correlationId: cor(),
      actionId: 'rename',
      args: { name: 'Augusta' },
      stateVersion: 0,
    });
    expect(result.type).toBe('patch');
    if (result.type !== 'patch') return;
    expect(result.patch.ops).toHaveLength(1);
    expect(result.patch.ops[0]).toMatchObject({
      op: 'replaceRow',
      tableId: 'tbl',
      rowKey: '1',
    });
    const applied = applyPatch(mounted.tree, result.patch, {
      declaredActions: view.actionIds,
      skipSerializedSize: true,
    });
    expect(applied.ok).toBe(true);
  });

  it('navigate effect is declarative data only', () => {
    const session = createViewSession(view, { sessionId: 'sess_12', pinned: pin() });
    session.mount(cor());
    const result = session.dispatch({
      correlationId: cor(),
      actionId: 'go',
      stateVersion: 0,
    });
    expect(result.type).toBe('patch');
    if (result.type !== 'patch') return;
    expect(result.effects).toEqual([{ kind: 'navigate', to: '/home' }]);
  });

  it('rejects invalid pin digests', () => {
    expect(() =>
      createViewSession(view, {
        sessionId: 'sess_x',
        pinned: { artifactDigest: 'nope' as never, releaseId: pin().releaseId },
      }),
    ).toThrow(PlatformError);
  });

  it('double mount conflicts', () => {
    const session = createViewSession(view, { sessionId: 'sess_13', pinned: pin() });
    session.mount(cor());
    const again = session.mount(cor());
    expect(again.type).toBe('error');
  });

  it('mountAction runs once and returns effects', () => {
    const auto = defineView({
      id: 'demo.auto',
      version: '1.0.0',
      initialState: { status: 'idle' },
      mountAction: 'boot',
      actions: {
        boot: {
          payload: z.object({}).optional(),
          handler(state) {
            return {
              state: { ...state, status: 'loading' },
              effects: [
                {
                  kind: 'invoke',
                  contractId: 'demo.list',
                  input: {},
                  onResult: 'loaded',
                },
              ],
            };
          },
        },
        loaded: {
          payload: z.object({}).optional(),
          handler(state) {
            return { state: { ...state, status: 'ready' } };
          },
        },
      },
      render: (state) => Text({ content: state.status }),
    });
    const session = createViewSession(auto, { sessionId: 'sess_mount_auto', pinned: pin() });
    const mounted = session.mount(cor());
    expect(mounted.type).toBe('render');
    if (mounted.type !== 'render') return;
    expect(session.state().status).toBe('loading');
    expect(mounted.effects).toHaveLength(1);
    expect(mounted.effects[0]).toMatchObject({ kind: 'invoke', contractId: 'demo.list' });
  });
});
