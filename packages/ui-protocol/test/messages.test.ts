import { describe, expect, it } from 'vitest';
import {
  MAX_PATCH_OPS,
  appToHostMessageSchema,
  hostToAppEventSchema,
  parseAppToHostMessage,
  parseHostToAppEvent,
} from '../src/index.js';
import { box, text } from './helpers.js';

const cor = 'cor_abcdefghijklmnopqrstuvwxyz0123456789ab';

describe('host → app events', () => {
  it('accepts mount', () => {
    const r = parseHostToAppEvent({
      type: 'mount',
      correlationId: cor,
      protocolVersion: '1.0.0',
      route: '/home',
    });
    expect(r.ok).toBe(true);
  });

  it('accepts action with formState', () => {
    const r = parseHostToAppEvent({
      type: 'action',
      correlationId: cor,
      actionId: 'save',
      args: { id: 1 },
      formState: { name: 'Ada' },
      stateVersion: 3,
    });
    expect(r.ok).toBe(true);
  });

  it('accepts inputChange', () => {
    const r = hostToAppEventSchema.safeParse({
      type: 'inputChange',
      correlationId: cor,
      nodeId: 'n1',
      name: 'email',
      value: 'a@b.co',
      stateVersion: 1,
    });
    expect(r.success).toBe(true);
  });

  it('accepts unmount', () => {
    expect(parseHostToAppEvent({ type: 'unmount', correlationId: cor }).ok).toBe(true);
  });

  it('rejects action with invalid actionId', () => {
    expect(
      parseHostToAppEvent({
        type: 'action',
        correlationId: cor,
        actionId: 'NOT VALID',
        stateVersion: 1,
      }).ok,
    ).toBe(false);
  });

  it('rejects mount with external navigate-like route', () => {
    expect(
      parseHostToAppEvent({
        type: 'mount',
        correlationId: cor,
        protocolVersion: '1.0.0',
        route: 'https://evil.com',
      }).ok,
    ).toBe(false);
  });

  it('rejects missing correlationId', () => {
    expect(parseHostToAppEvent({ type: 'unmount' }).ok).toBe(false);
  });
});

describe('app → host messages', () => {
  it('accepts render', () => {
    const r = parseAppToHostMessage({
      type: 'render',
      correlationId: cor,
      tree: box([text('Hi')], 'root'),
      stateVersion: 1,
    });
    expect(r.ok).toBe(true);
  });

  it('accepts patch', () => {
    const r = appToHostMessageSchema.safeParse({
      type: 'patch',
      correlationId: cor,
      patch: {
        ops: [{ op: 'remove', id: 't1' }],
      },
      stateVersion: 2,
    });
    expect(r.success).toBe(true);
  });

  it('accepts navigate internal only', () => {
    expect(
      parseAppToHostMessage({
        type: 'navigate',
        correlationId: cor,
        route: '/apps/crm',
        stateVersion: 1,
      }).ok,
    ).toBe(true);
    expect(
      parseAppToHostMessage({
        type: 'navigate',
        correlationId: cor,
        route: 'https://evil.com',
        stateVersion: 1,
      }).ok,
    ).toBe(false);
  });

  it('accepts toast', () => {
    expect(
      parseAppToHostMessage({
        type: 'toast',
        correlationId: cor,
        message: 'Saved',
        tone: 'success',
        stateVersion: 1,
      }).ok,
    ).toBe(true);
  });

  it('accepts error', () => {
    expect(
      parseAppToHostMessage({
        type: 'error',
        correlationId: cor,
        error: {
          code: 'VALIDATION_FAILED',
          message: 'bad',
          retryable: false,
        },
      }).ok,
    ).toBe(true);
  });

  it('rejects patch over MAX_PATCH_OPS', () => {
    const ops = Array.from({ length: MAX_PATCH_OPS + 1 }, (_, i) => ({
      op: 'remove' as const,
      id: `n${i}`,
    }));
    expect(
      parseAppToHostMessage({
        type: 'patch',
        correlationId: cor,
        patch: { ops },
        stateVersion: 1,
      }).ok,
    ).toBe(false);
  });

  it('rejects unknown message type', () => {
    expect(
      parseAppToHostMessage({
        type: 'eval',
        correlationId: cor,
        code: '1+1',
      }).ok,
    ).toBe(false);
  });

  it('rejects navigate with javascript: route', () => {
    expect(
      parseAppToHostMessage({
        type: 'navigate',
        correlationId: cor,
        route: 'javascript:alert(1)',
        stateVersion: 1,
      }).ok,
    ).toBe(false);
  });
});
