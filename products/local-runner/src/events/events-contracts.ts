/**
 * Versioned event contracts derived from the ACTIVE release snapshot (12.01).
 * Subscribers pin the exact resolved event version at install/release time.
 */

import type { JsonValue } from '@meitheal/contracts';
import type { AppRegistry } from '@meitheal/adapter-sqlite';
import type { ReleaseSnapshot } from '@meitheal/registry';

export type DeliverySemantics = 'at-least-once';

export interface EventContractRecord {
  readonly eventType: string;
  readonly version: string;
  readonly payloadSchema: { readonly [key: string]: JsonValue };
  readonly payloadDigest: string;
  readonly producerAppId: string;
  readonly producerAppVersion: string;
  readonly deliverySemantics: DeliverySemantics;
}

export interface EventContractsRegistry {
  refresh(): void;
  list(): readonly EventContractRecord[];
  get(eventType: string, version?: string): EventContractRecord | undefined;
  getActiveRelease(): ReleaseSnapshot | undefined;
}

export function createEventContractsRegistry(options: {
  registry: AppRegistry;
}): EventContractsRegistry {
  let cache: EventContractRecord[] = [];
  let active: ReleaseSnapshot | undefined;

  const rebuild = (): void => {
    active = options.registry.getActiveRelease();
    const next: EventContractRecord[] = [];
    if (!active) {
      cache = [];
      return;
    }
    for (const pin of active.apps) {
      if (pin.status !== 'active') continue;
      const published = options.registry.getVersion(pin.appId, pin.version);
      if (!published) continue;
      for (const ev of published.manifest.provides.events) {
        next.push({
          eventType: ev.id,
          version: ev.version,
          payloadSchema: ev.payloadSchema,
          payloadDigest: ev.payloadDigest,
          producerAppId: pin.appId,
          producerAppVersion: pin.version,
          deliverySemantics: 'at-least-once',
        });
      }
    }
    cache = next.sort((a, b) =>
      a.eventType === b.eventType
        ? a.version.localeCompare(b.version)
        : a.eventType.localeCompare(b.eventType),
    );
  };

  rebuild();

  return {
    refresh: rebuild,
    list() {
      rebuild();
      return cache;
    },
    get(eventType, version) {
      rebuild();
      if (version !== undefined) {
        return cache.find((c) => c.eventType === eventType && c.version === version);
      }
      const matches = cache.filter((c) => c.eventType === eventType);
      return matches[matches.length - 1];
    },
    getActiveRelease() {
      rebuild();
      return active;
    },
  };
}

/** Handler function id convention for an event subscription: `on.<eventType>`. */
export function subscriptionHandlerId(eventType: string): string {
  return `on.${eventType}`;
}
