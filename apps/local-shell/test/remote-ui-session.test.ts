import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CorrelationId } from '@meitheal/contracts';
import type { UiNode, UiPatch } from '@meitheal/ui-protocol';
import {
  classifySequence,
  DEFAULT_MAX_ACTION_QUEUE,
  RemoteUiSessionClient,
} from '../src/remote-ui/session';
import {
  RemoteUiTransportError,
  type RemoteUiActionRequest,
  type RemoteUiActionResult,
  type RemoteUiMountResult,
  type RemoteUiTransport,
} from '../src/remote-ui/transport';

const root = (id = 'root'): UiNode => ({
  id,
  type: 'VStack',
  props: { gap: 'md' },
  children: [{ id: 't1', type: 'Text', props: { content: 'Hello' } }],
});

const tableTree = (): UiNode => ({
  id: 'root',
  type: 'VStack',
  props: {},
  children: [
    {
      id: 'tbl',
      type: 'Table',
      props: {
        caption: 'Items',
        rowKey: 'id',
        columns: [
          { key: 'id', header: 'ID' },
          { key: 'name', header: 'Name' },
        ],
        rows: [
          { id: '1', name: 'One' },
          { id: '2', name: 'Two' },
        ],
      },
    },
  ],
});

function createFakeTransport(
  overrides: Partial<{
    mount: RemoteUiMountResult;
    action: (req: RemoteUiActionRequest) => Promise<RemoteUiActionResult>;
    failMount: Error;
    failAction: Error;
    actionImpl: RemoteUiTransport['action'];
  }> = {},
): RemoteUiTransport & { calls: { action: RemoteUiActionRequest[]; unmount: string[] } } {
  const calls = { action: [] as RemoteUiActionRequest[], unmount: [] as string[] };
  return {
    calls,
    listViews: async () => ({ views: [] }),
    mount: async () => {
      if (overrides.failMount) throw overrides.failMount;
      return (
        overrides.mount ?? {
          sessionId: 'sess_1',
          protocolVersion: '1.2.0',
          sequence: 1,
          tree: root(),
        }
      );
    },
    action: async (req) => {
      calls.action.push(req);
      if (overrides.failAction) throw overrides.failAction;
      if (overrides.actionImpl) return overrides.actionImpl(req);
      if (overrides.action) return overrides.action(req);
      return { sequence: req.sequence + 1 };
    },
    unmount: async ({ sessionId }) => {
      calls.unmount.push(sessionId);
    },
  };
}

describe('classifySequence', () => {
  it('classifies apply / stale / duplicate / gap / invalid', () => {
    expect(classifySequence(3, 4)).toBe('apply');
    expect(classifySequence(3, 2)).toBe('stale');
    expect(classifySequence(3, 3)).toBe('duplicate');
    expect(classifySequence(3, 5)).toBe('gap');
    expect(classifySequence(3, -1)).toBe('invalid');
  });
});

describe('RemoteUiSessionClient', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('mounts a validated tree and exposes snapshot', async () => {
    const transport = createFakeTransport();
    const client = new RemoteUiSessionClient({ transport });
    await client.mount({ appId: 'demo', viewId: 'home' });
    const snap = client.getSnapshot();
    expect(snap.status).toBe('ready');
    expect(snap.sessionId).toBe('sess_1');
    expect(snap.sequence).toBe(1);
    expect(snap.tree?.type).toBe('VStack');
  });

  it('rejects invalid mount trees', async () => {
    const transport = createFakeTransport({
      mount: {
        sessionId: 's',
        protocolVersion: '1.2.0',
        sequence: 1,
        tree: { type: 'Nope', props: {} },
      },
    });
    const client = new RemoteUiSessionClient({ transport });
    await client.mount({ appId: 'a', viewId: 'v' });
    expect(client.getSnapshot().status).toBe('error');
  });

  it('applies patches including row ops', async () => {
    const transport = createFakeTransport({
      mount: {
        sessionId: 's',
        protocolVersion: '1.2.0',
        sequence: 1,
        tree: tableTree(),
      },
    });
    const client = new RemoteUiSessionClient({ transport });
    await client.mount({ appId: 'a', viewId: 'v' });

    const replaceRow: UiPatch = {
      ops: [{ op: 'replaceRow', tableId: 'tbl', rowKey: '1', row: { id: '1', name: 'Uno' } }],
    };
    expect(client.applyLocalPatch(replaceRow, 2)).toBe(true);
    expect(client.getSnapshot().sequence).toBe(2);

    const insertRow: UiPatch = {
      ops: [{ op: 'insertRow', tableId: 'tbl', index: 1, row: { id: '1b', name: 'Mid' } }],
    };
    expect(client.applyLocalPatch(insertRow, 3)).toBe(true);

    const removeRow: UiPatch = {
      ops: [{ op: 'removeRow', tableId: 'tbl', rowKey: '2' }],
    };
    expect(client.applyLocalPatch(removeRow, 4)).toBe(true);
    expect(client.getSnapshot().sequence).toBe(4);
  });

  it('ignores stale and duplicate sequences', async () => {
    const transport = createFakeTransport();
    const client = new RemoteUiSessionClient({ transport });
    await client.mount({ appId: 'a', viewId: 'v' });
    expect(client.applyLocalSnapshot(root(), 1)).toBe(false); // duplicate
    expect(client.applyLocalSnapshot(root(), 0)).toBe(false); // stale
    expect(client.getSnapshot().sequence).toBe(1);
  });

  it('signals resync on sequence gap without snapshot or patches', async () => {
    const transport = createFakeTransport({
      action: async () => ({ sequence: 5 }),
    });
    let resync = 0;
    const client = new RemoteUiSessionClient({
      transport,
      onNeedsResync: () => {
        resync += 1;
      },
    });
    await client.mount({ appId: 'a', viewId: 'v' });
    client.enqueueAction({ type: 'action', actionId: 'noop' });
    await vi.waitFor(() => expect(client.getSnapshot().status).toBe('resync'));
    expect(resync).toBe(1);
  });

  it('accepts gap when patches are provided (invoke multi-step)', async () => {
    const transport = createFakeTransport();
    const client = new RemoteUiSessionClient({ transport });
    await client.mount({ appId: 'a', viewId: 'v' });
    expect(client.applyLocalPatch({ ops: [{ op: 'remove', id: 't1' }] }, 5)).toBe(true);
    expect(client.getSnapshot().sequence).toBe(5);
    expect(client.getSnapshot().status).toBe('ready');
  });

  it('accepts gap when snapshot is provided', async () => {
    const transport = createFakeTransport();
    const client = new RemoteUiSessionClient({ transport });
    await client.mount({ appId: 'a', viewId: 'v' });
    expect(client.applyLocalSnapshot(root('new'), 10)).toBe(true);
    expect(client.getSnapshot().sequence).toBe(10);
    expect(client.getSnapshot().tree?.id).toBe('new');
  });

  it('retries network errors with the SAME correlation id', async () => {
    const ids: CorrelationId[] = [];
    let attempts = 0;
    const transport = createFakeTransport({
      actionImpl: async (req) => {
        attempts += 1;
        ids.push(req.correlationId as CorrelationId);
        if (attempts < 3) {
          throw new RemoteUiTransportError('network down', true);
        }
        return { sequence: req.sequence + 1 };
      },
    });
    const client = new RemoteUiSessionClient({
      transport,
      maxNetworkRetries: 5,
      createCorrelationId: () => 'cor_fixedretryid0001' as CorrelationId,
    });
    await client.mount({ appId: 'a', viewId: 'v' });
    client.enqueueAction({ type: 'action', actionId: 'save.item' });
    await vi.waitFor(() => expect(client.getSnapshot().actionInFlight).toBe(false));
    await vi.waitFor(() => expect(attempts).toBe(3));
    expect(ids.every((id) => id === 'cor_fixedretryid0001')).toBe(true);
    expect(new Set(ids).size).toBe(1);
  });

  it('serializes actions one-in-flight and bounds the queue', async () => {
    let release!: (v: RemoteUiActionResult) => void;
    const gate = new Promise<RemoteUiActionResult>((r) => {
      release = r;
    });
    let actionCount = 0;
    const transport = createFakeTransport({
      actionImpl: async (req) => {
        actionCount += 1;
        if (actionCount === 1) return gate;
        return { sequence: req.sequence + 1 };
      },
    });
    const client = new RemoteUiSessionClient({
      transport,
      maxActionQueue: 3,
    });
    await client.mount({ appId: 'a', viewId: 'v' });
    client.enqueueAction({ type: 'action', actionId: 'a.one' });
    client.enqueueAction({ type: 'action', actionId: 'a.two' });
    client.enqueueAction({ type: 'action', actionId: 'a.three' });
    client.enqueueAction({ type: 'action', actionId: 'a.four' });
    expect(client.getSnapshot().queueLength).toBe(3);
    expect(client.getSnapshot().errorMessage).toMatch(/queue full/);
    expect(client.getSnapshot().actionInFlight).toBe(true);
    release({ sequence: 2 });
    await vi.waitFor(() => expect(client.getSnapshot().actionInFlight).toBe(false));
    expect(client.getSnapshot().queueLength).toBeLessThanOrEqual(DEFAULT_MAX_ACTION_QUEUE);
  });

  it('debounces inputChange and updates local form state immediately', async () => {
    vi.useFakeTimers();
    const transport = createFakeTransport();
    const client = new RemoteUiSessionClient({ transport, inputDebounceMs: 100 });
    await client.mount({ appId: 'a', viewId: 'v' });
    client.notifyInputChange('n1', 'name', 'A');
    client.notifyInputChange('n1', 'name', 'AB');
    expect(client.getFormValues()['name']).toBe('AB');
    expect(transport.calls.action.length).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    await vi.waitFor(() => expect(transport.calls.action.length).toBe(1));
    expect(transport.calls.action[0]?.event.type).toBe('inputChange');
  });

  it('handles toast and internal navigate only', async () => {
    const navigated: string[] = [];
    const toasts: string[] = [];
    const transport = createFakeTransport({
      actionImpl: async (req) => ({
        sequence: req.sequence + 1,
        toast: { message: 'Saved' },
        navigate: { route: '/apps/x' },
      }),
    });
    const client = new RemoteUiSessionClient({
      transport,
      onNavigate: (p) => navigated.push(p.route),
      onToast: (t) => toasts.push(t.message),
    });
    await client.mount({ appId: 'a', viewId: 'v' });
    client.enqueueAction({ type: 'action', actionId: 'save.item' });
    await vi.waitFor(() => expect(toasts).toEqual(['Saved']));
    expect(navigated).toEqual(['/apps/x']);
  });

  it('drops external navigate routes', async () => {
    const navigated: string[] = [];
    const transport = createFakeTransport({
      actionImpl: async (req) => ({
        sequence: req.sequence + 1,
        navigate: { route: 'https://evil.example' },
      }),
    });
    const client = new RemoteUiSessionClient({
      transport,
      onNavigate: (p) => navigated.push(p.route),
    });
    await client.mount({ appId: 'a', viewId: 'v' });
    client.enqueueAction({ type: 'action', actionId: 'go.away' });
    await vi.waitFor(() => expect(client.getSnapshot().actionInFlight).toBe(false));
    expect(navigated).toEqual([]);
  });

  it('marks session expired and clears queue', async () => {
    const transport = createFakeTransport({
      failAction: new RemoteUiTransportError('gone', false, 'SESSION_EXPIRED', 410),
    });
    const client = new RemoteUiSessionClient({ transport });
    await client.mount({ appId: 'a', viewId: 'v' });
    client.enqueueAction({ type: 'action', actionId: 'x.y' });
    await vi.waitFor(() => expect(client.getSnapshot().status).toBe('expired'));
    expect(client.getSnapshot().queueLength).toBe(0);
  });

  it('unmounts on view exit', async () => {
    const transport = createFakeTransport();
    const client = new RemoteUiSessionClient({ transport });
    await client.mount({ appId: 'a', viewId: 'v' });
    await client.unmount();
    expect(transport.calls.unmount).toEqual(['sess_1']);
    expect(client.getSnapshot().status).toBe('unmounted');
  });

  it('remount recovers from expired state', async () => {
    const transport = createFakeTransport();
    const client = new RemoteUiSessionClient({ transport });
    await client.mount({ appId: 'a', viewId: 'v' });
    await client.remount();
    expect(client.getSnapshot().status).toBe('ready');
    expect(transport.calls.unmount.length).toBeGreaterThan(0);
  });
});
