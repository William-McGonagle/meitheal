/**
 * Explicit simulated adapters for email/ai/http/connections/webhooks (Phase 13.06).
 * Default-deny outbound; results are labelled simulated; fixture usage is recorded.
 */

import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, capabilityUnavailable, type JsonValue } from '@meitheal/contracts';
import { recordFixtureUsage } from '@meitheal/adapter-sqlite';

function localId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

const FIXTURE_HTTP_URL = 'https://fixture.local/http';
const FIXTURE_WEBHOOK_URL = 'https://fixture.local/webhook';

export interface ServiceFixtures {
  emailSend(input: {
    installationId: string;
    appId: string;
    to: string;
    subject: string;
    body: string;
  }): { simulated: true; messageId: string; fixtureId: string };
  aiGenerate(input: { installationId: string; appId: string; prompt: string }): {
    simulated: true;
    text: string;
    fixtureId: string;
  };
  httpRequest(input: {
    installationId: string;
    appId: string;
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: JsonValue;
  }): { simulated: true; status: number; body: JsonValue; fixtureId: string };
  connectionsGet(input: { installationId: string; appId: string; connectionId: string }): {
    simulated: true;
    connectionId: string;
    fixtureId: string;
    status: 'ready' | 'missing';
  };
}

export function createServiceFixtures(options: {
  db: DatabaseSync;
  now?: () => Date;
}): ServiceFixtures {
  const now = options.now ?? (() => new Date());

  function record(
    capability: string,
    fixtureId: string,
    installationId: string,
    appId: string,
    detail?: JsonValue,
  ): void {
    recordFixtureUsage(options.db, {
      id: localId('fxu'),
      capability,
      fixtureId,
      installationId,
      appId,
      ...(detail !== undefined ? { detail } : {}),
      now: now(),
    });
  }

  return {
    emailSend(input) {
      const fixtureId = 'email.local.mock';
      const messageId = localId('simmsg');
      record('email', fixtureId, input.installationId, input.appId, {
        to: input.to,
        subject: input.subject,
        // Never persist body plaintext at length that could leak secrets; truncate.
        bodyPreview: input.body.slice(0, 64),
        delivered: false,
      });
      return { simulated: true, messageId, fixtureId };
    },

    aiGenerate(input) {
      const fixtureId = 'ai.local.mock';
      record('ai', fixtureId, input.installationId, input.appId, {
        promptLength: input.prompt.length,
        charged: false,
      });
      return {
        simulated: true,
        text: `[simulated] echo: ${input.prompt.slice(0, 200)}`,
        fixtureId,
      };
    },

    httpRequest(input) {
      const method = input.method.toUpperCase();
      if (input.url === FIXTURE_HTTP_URL || input.url === FIXTURE_WEBHOOK_URL) {
        const fixtureId =
          input.url === FIXTURE_WEBHOOK_URL ? 'webhooks.local.mock' : 'http.local.mock';
        record('http', fixtureId, input.installationId, input.appId, {
          method,
          url: input.url,
          outbound: false,
        });
        return {
          simulated: true,
          status: 200,
          body: {
            simulated: true,
            method,
            url: input.url,
            echo: input.body ?? null,
          },
          fixtureId,
        };
      }
      throw capabilityUnavailable(
        'http',
        'outbound HTTP is default-deny; only fixture.local URLs are simulated',
      );
    },

    connectionsGet(input) {
      const fixtureId = 'connections.local.mock';
      const known = input.connectionId === 'fixture.connection';
      record('connections', fixtureId, input.installationId, input.appId, {
        connectionId: input.connectionId,
        status: known ? 'ready' : 'missing',
      });
      return {
        simulated: true,
        connectionId: input.connectionId,
        fixtureId,
        status: known ? 'ready' : 'missing',
      };
    },
  };
}

/** Thrown when a production-looking outbound path is attempted without a fixture. */
export function denyOutbound(capability: string): never {
  throw new PlatformError(
    'CAPABILITY_UNAVAILABLE',
    `Capability "${capability}" is unavailable: outbound disabled`,
    {
      details: { capability },
    },
  );
}
