/**
 * Composed interface page: host view only.
 * Slot contributions are nested inside the host guest via in-page `<Slot>` (ADR-0012).
 */
import { useMemo } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import type { ContributionEntry } from '@meitheal/guest';
import { ApiError, getInterfaceInfo, listUiViews, type ContributionStatusView } from '../api';
import type { RemoteUiTransport, RemoteUiViewSummary } from '../remote-ui';
import { useAsync } from '../use-async';
import { AppViewMount } from './AppViewMount';

export interface ComposedInterfacePageProps {
  readonly interfaceId: string;
  readonly hostAppId: string;
  readonly hostViewId: string;
  readonly title: string;
  readonly params: Record<string, string>;
  readonly csrfToken: string;
  readonly transport: RemoteUiTransport;
  readonly onHostNavigate?: (route: string) => void;
  /** When `app`, suppress host H1 — the app view owns page chrome. */
  readonly chrome?: 'host' | 'app';
}

function activeContributions(
  slots: Array<{ slotId: string; contributions: ContributionStatusView[] }> | undefined,
  slotId: string,
): ContributionStatusView[] {
  if (!slots) return [];
  const slot = slots.find((s) => s.slotId === slotId);
  if (!slot) return [];
  return slot.contributions.filter((c) => c.state === 'active');
}

function lookupView(
  views: readonly RemoteUiViewSummary[] | undefined,
  appId: string,
  viewId: string,
): RemoteUiViewSummary | undefined {
  return views?.find((v) => v.appId === appId && v.viewId === viewId);
}

function buildContributionCatalog(
  slots: Array<{ slotId: string; contributions: ContributionStatusView[] }> | undefined,
  views: readonly RemoteUiViewSummary[] | undefined,
): Record<string, ContributionEntry[]> {
  if (!slots) return {};
  const out: Record<string, ContributionEntry[]> = {};
  for (const slot of slots) {
    const active = activeContributions(slots, slot.slotId);
    const entries: ContributionEntry[] = [];
    for (const c of active) {
      const meta = lookupView(views, c.appId, c.viewId);
      if (!meta?.guestUrl) continue;
      entries.push({
        appId: c.appId,
        viewId: c.viewId,
        guestUrl: meta.guestUrl,
        title: c.title,
        order: c.order,
        contributionId: c.contributionId,
      });
    }
    if (entries.length > 0) out[slot.slotId] = entries;
  }
  return out;
}

export function ComposedInterfacePage({
  interfaceId,
  hostAppId,
  hostViewId,
  title,
  params,
  csrfToken,
  transport,
  onHostNavigate,
  chrome = 'host',
}: ComposedInterfacePageProps) {
  const detail = useAsync(() => getInterfaceInfo(interfaceId), [csrfToken, interfaceId]);
  const catalog = useAsync(() => listUiViews(csrfToken), [csrfToken]);
  const mountParams = useMemo(() => params, [params]);

  const contributions = useMemo(
    () => buildContributionCatalog(detail.data?.slots, catalog.data?.views),
    [detail.data?.slots, catalog.data?.views],
  );

  if (detail.error instanceof ApiError && detail.error.status === 403) {
    return (
      <EmptyState
        title="Page unavailable"
        description="You do not have permission to view this interface."
      />
    );
  }

  if (detail.error) {
    return (
      <Banner status="error" title="Something went wrong" description={detail.error.message} />
    );
  }

  if (!detail.data || !catalog.data) {
    return (
      <HStack gap={2} align="center">
        <Spinner size="sm" />
        <Text>Loading…</Text>
      </HStack>
    );
  }

  const hostMeta = lookupView(catalog.data.views, hostAppId, hostViewId);

  return (
    <VStack gap={4}>
      {chrome === 'host' ? <Heading level={1}>{title}</Heading> : null}
      <AppViewMount
        appId={hostAppId}
        viewId={hostViewId}
        title={title}
        transport={transport}
        csrfToken={csrfToken}
        params={mountParams}
        contributions={contributions}
        {...(hostMeta?.uiMode !== undefined ? { uiMode: hostMeta.uiMode } : {})}
        {...(hostMeta?.guestUrl !== undefined ? { guestUrl: hostMeta.guestUrl } : {})}
        {...(onHostNavigate !== undefined ? { onHostNavigate } : {})}
        chrome="app"
      />
    </VStack>
  );
}
