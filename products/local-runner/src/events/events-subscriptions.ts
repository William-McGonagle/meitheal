/**
 * Subscription resolution against pinned event contracts (12.03).
 *
 * Convention (until a first-class manifest `subscriptions` field exists):
 * an active app that depends on event E (exact resolved version in the release pin)
 * and provides function `on.<E>` is a subscriber. Handler input is the event envelope.
 *
 * Uninstall / disable: app pins with status !== 'active' are not subscribed.
 * Undelivered events are retained until delivered or retention/dead-letter — default
 * policy is retain (no skip-on-uninstall of already-queued deliveries; new fan-out
 * simply omits the uninstalled subscriber).
 */

import type { AppRegistry } from '@meitheal/adapter-sqlite';
import type { ReleaseSnapshot } from '@meitheal/registry';
import { subscriptionHandlerId } from './events-contracts.js';

export interface ResolvedSubscription {
  readonly eventType: string;
  readonly pinnedEventVersion: string;
  readonly subscriberAppId: string;
  readonly subscriberAppVersion: string;
  readonly subscriberInstallationId: string;
  readonly handlerFunctionId: string;
  readonly handlerFunctionVersion: string;
  readonly artifactDigest: string;
  readonly releaseId: string;
}

export interface SubscriptionsResolver {
  refresh(): void;
  list(eventType?: string): readonly ResolvedSubscription[];
  forEvent(eventType: string): readonly ResolvedSubscription[];
}

export function createSubscriptionsResolver(options: {
  registry: AppRegistry;
  resolveInstallationId: (appId: string, version: string) => string | undefined;
}): SubscriptionsResolver {
  let cache: ResolvedSubscription[] = [];

  const rebuild = (): void => {
    const active: ReleaseSnapshot | undefined = options.registry.getActiveRelease();
    const next: ResolvedSubscription[] = [];
    if (!active) {
      cache = [];
      return;
    }
    for (const pin of active.apps) {
      if (pin.status !== 'active') continue;
      const published = options.registry.getVersion(pin.appId, pin.version);
      if (!published) continue;
      const installationId = options.resolveInstallationId(pin.appId, pin.version);
      if (!installationId) continue;

      const eventDeps = pin.resolvedDependencies.filter((d) => d.kind === 'event');
      for (const dep of eventDeps) {
        const handlerId = subscriptionHandlerId(dep.id);
        const handler = published.manifest.provides.functions.find((f) => f.id === handlerId);
        if (!handler) continue;
        next.push({
          eventType: dep.id,
          pinnedEventVersion: dep.version,
          subscriberAppId: pin.appId,
          subscriberAppVersion: pin.version,
          subscriberInstallationId: installationId,
          handlerFunctionId: handler.id,
          handlerFunctionVersion: handler.version,
          artifactDigest: pin.artifactDigest,
          releaseId: active.releaseId,
        });
      }
    }
    cache = next.sort((a, b) =>
      a.eventType === b.eventType
        ? a.subscriberAppId.localeCompare(b.subscriberAppId)
        : a.eventType.localeCompare(b.eventType),
    );
  };

  rebuild();

  return {
    refresh: rebuild,
    list(eventType) {
      rebuild();
      if (eventType === undefined) return cache;
      return cache.filter((s) => s.eventType === eventType);
    },
    forEvent(eventType) {
      return this.list(eventType);
    },
  };
}
