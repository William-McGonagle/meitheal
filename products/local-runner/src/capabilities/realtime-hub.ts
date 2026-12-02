/**
 * Authorized local realtime fan-out via SSE (Phase 13.05).
 * Channels are scoped to installation; identity is derived at the trusted boundary.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { PlatformError, type JsonValue } from '@meitheal/contracts';

export interface RealtimeHub {
  publish(input: {
    installationId: string;
    channel: string;
    payload: JsonValue;
    actorUserId: string | null;
  }): void;
  /** Subscribe an authorized SSE response to an installation channel. */
  subscribe(input: {
    res: ServerResponse;
    req: IncomingMessage;
    installationId: string;
    channel: string;
    userId: string;
  }): void;
  subscriberCount(installationId: string, channel: string): number;
}

type Subscriber = {
  res: ServerResponse;
  userId: string;
};

function channelKey(installationId: string, channel: string): string {
  return `${installationId}::${channel}`;
}

function assertChannel(channel: string): string {
  if (!/^[a-z][a-z0-9._-]{0,63}$/.test(channel)) {
    throw new PlatformError('VALIDATION_FAILED', 'Invalid realtime channel');
  }
  return channel;
}

export function createRealtimeHub(): RealtimeHub {
  const subs = new Map<string, Set<Subscriber>>();

  function writeEvent(res: ServerResponse, event: string, data: unknown): void {
    try {
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch {
      /* client gone */
    }
  }

  return {
    publish(input) {
      const ch = assertChannel(input.channel);
      const key = channelKey(input.installationId, ch);
      const set = subs.get(key);
      if (!set || set.size === 0) return;
      const dead: Subscriber[] = [];
      for (const sub of set) {
        if (sub.res.writableEnded) {
          dead.push(sub);
          continue;
        }
        writeEvent(sub.res, 'message', {
          channel: ch,
          payload: input.payload,
          at: new Date().toISOString(),
        });
      }
      for (const d of dead) set.delete(d);
    },

    subscribe(input) {
      const ch = assertChannel(input.channel);
      const key = channelKey(input.installationId, ch);
      input.res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      writeEvent(input.res, 'ready', { channel: ch, installationId: input.installationId });
      const sub: Subscriber = { res: input.res, userId: input.userId };
      let set = subs.get(key);
      if (!set) {
        set = new Set();
        subs.set(key, set);
      }
      set.add(sub);
      const cleanup = () => {
        set?.delete(sub);
        if (set && set.size === 0) subs.delete(key);
      };
      input.req.on('close', cleanup);
      input.res.on('close', cleanup);
    },

    subscriberCount(installationId, channel) {
      return subs.get(channelKey(installationId, channel))?.size ?? 0;
    },
  };
}
