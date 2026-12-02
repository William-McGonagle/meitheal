import { describe, expect, it } from 'vitest';
import { PlatformError } from '@meitheal/contracts';
import {
  DEFAULT_UI_SESSION_TTL_MS,
  MAX_IPC_MESSAGE_BYTES,
  MAX_UI_SESSIONS_PER_USER_APP,
  UI_ACTION_DEADLINE_MS,
  encodeIpcMessage,
  tryParseIpcPayload,
} from '../src/exec/exec-ipc.js';

describe('ui IPC constants and framing', () => {
  it('exports bounded UI session constants', () => {
    expect(DEFAULT_UI_SESSION_TTL_MS).toBe(30 * 60 * 1000);
    expect(MAX_UI_SESSIONS_PER_USER_APP).toBe(8);
    expect(UI_ACTION_DEADLINE_MS).toBe(30_000);
  });

  it('parses ui_mount / ui_action / ui_unmount / ui_result envelopes', () => {
    const mount = tryParseIpcPayload({
      v: 1,
      type: 'ui_mount',
      id: 'ui_1',
      sessionId: 'uis_x',
      viewId: 'items.board',
      correlationId: 'cor_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      pin: {
        artifactDigest: `sha256:${'ab'.repeat(32)}`,
        releaseId: 'rel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
      auth: { userId: 'usr_a', roles: ['owner'] },
    });
    expect(mount.type).toBe('ui_mount');

    const action = tryParseIpcPayload({
      v: 1,
      type: 'ui_action',
      id: 'ui_2',
      sessionId: 'uis_x',
      correlationId: 'cor_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      event: {
        type: 'inputChange',
        correlationId: 'cor_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        nodeId: 'draft',
        name: 'draft',
        value: 'hi',
        stateVersion: 0,
      },
    });
    expect(action.type).toBe('ui_action');

    const unmount = tryParseIpcPayload({
      v: 1,
      type: 'ui_unmount',
      id: 'ui_3',
      sessionId: 'uis_x',
    });
    expect(unmount.type).toBe('ui_unmount');

    const result = tryParseIpcPayload({
      v: 1,
      type: 'ui_result',
      id: 'ui_2',
      ok: true,
      result: { type: 'patch', stateVersion: 1, patch: { ops: [{ op: 'remove', id: 'x' }] } },
    });
    expect(result.type).toBe('ui_result');
  });

  it('rejects invalid IPC envelopes', () => {
    expect(() => tryParseIpcPayload(null)).toThrow(PlatformError);
    expect(() => tryParseIpcPayload({ v: 2, type: 'ui_mount' })).toThrow(PlatformError);
    expect(() => tryParseIpcPayload(['ui_mount'])).toThrow(PlatformError);
    expect(() => tryParseIpcPayload({ type: 'ui_mount' })).toThrow(PlatformError);
  });

  it('encodes framed messages and rejects oversized payloads', () => {
    const framed = encodeIpcMessage({ v: 1, type: 'ping' });
    expect(framed.readUInt32BE(0)).toBe(framed.byteLength - 4);
    const huge = { v: 1, type: 'log', message: 'x'.repeat(MAX_IPC_MESSAGE_BYTES) };
    expect(() => encodeIpcMessage(huge)).toThrow(PlatformError);
    expect(() => tryParseIpcPayload(huge)).toThrow(PlatformError);
  });
});
