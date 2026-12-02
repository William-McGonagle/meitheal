import { useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { List, ListItem } from '@astryxdesign/core/List';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import {
  ApiError,
  getInterfaceInfo,
  getInterfaces,
  previewInterface,
  selectInterfaceImplementation,
  setInterfaceContribution,
  type ContributionStatusView,
  type InterfaceCatalogItem,
  type InterfaceInspectView,
} from '../api';
import { useAsync } from '../use-async';

function ErrorBanner({ error }: { error: Error }) {
  return <Banner status="error" title="Something went wrong" description={error.message} />;
}

function ContributionRow({
  c,
  csrfToken,
  onChanged,
}: {
  c: ContributionStatusView;
  csrfToken: string;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const enabled = c.state === 'active';
  const toggle = async () => {
    setBusy(true);
    try {
      await setInterfaceContribution(csrfToken, {
        appId: c.appId,
        extensionId: c.extensionId,
        contributionId: c.contributionId,
        enabled: !enabled,
      });
      onChanged();
    } catch (err) {
      window.alert(err instanceof ApiError ? err.message : 'Toggle failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <ListItem
      label={`${c.title} (${c.appId}/${c.extensionId})`}
      description={`${c.state}${c.adaptedFrom ? ` · adapted from ${c.adaptedFrom}` : ''}${c.reason ? ` · ${c.reason}` : ''}`}
      endContent={
        <HStack gap={2} align="center">
          <Badge label={c.state} />
          <Button
            label={enabled ? 'Disable' : 'Enable'}
            variant="secondary"
            isDisabled={busy || (c.state !== 'active' && c.state !== 'disabled-by-owner')}
            onClick={() => void toggle()}
          />
        </HStack>
      }
    />
  );
}

function InterfaceDetail({
  interfaceId,
  csrfToken,
  onBack,
}: {
  interfaceId: string;
  csrfToken: string;
  onBack: () => void;
}) {
  const detail = useAsync(() => getInterfaceInfo(interfaceId), [interfaceId]);
  const data: InterfaceInspectView | undefined = detail.data;
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const runPreview = async () => {
    setBusy(true);
    setPreviewText(null);
    try {
      const res = await previewInterface(csrfToken, {
        interfaceId,
        context: { customerId: '00000000-0000-4000-8000-00000000a001' },
      });
      setPreviewText(
        JSON.stringify(
          {
            implementation: res.implementation,
            isolated: res.isolated,
            protocolVersion: res.protocolVersion,
            tree: res.tree,
          },
          null,
          2,
        ),
      );
    } catch (err) {
      setPreviewText(err instanceof Error ? err.message : 'Preview failed');
    } finally {
      setBusy(false);
    }
  };

  const selectImpl = async (appId: string, viewId: string) => {
    setBusy(true);
    try {
      await selectInterfaceImplementation(csrfToken, { interfaceId, appId, viewId });
      detail.reload();
    } catch (err) {
      window.alert(err instanceof ApiError ? err.message : 'Select failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <VStack gap={4}>
      <HStack gap={2} align="center" justify="between">
        <Heading level={1}>{interfaceId}</Heading>
        <Button label="Back" variant="secondary" onClick={onBack} />
      </HStack>
      {detail.error ? <ErrorBanner error={detail.error} /> : null}
      {!data && !detail.error ? (
        <HStack gap={2} align="center">
          <Spinner size="sm" />
          <Text>Loading…</Text>
        </HStack>
      ) : null}
      {data ? (
        <>
          <Card padding={4}>
            <VStack gap={2}>
              <Text weight="bold">
                {data.interface.interfaceId}@{data.interface.version}
              </Text>
              <Text color="secondary">
                Provider {data.interface.providerAppId}@{data.interface.providerVersion}
                {data.interface.route ? ` · route ${data.interface.route}` : ''}
              </Text>
              {data.interface.adapters && data.interface.adapters.length > 0 ? (
                <Text color="secondary">Adapters: {data.interface.adapters.join(', ')}</Text>
              ) : null}
            </VStack>
          </Card>

          <Card padding={4}>
            <VStack gap={2}>
              <Text weight="bold">Slot inspector</Text>
              {data.slots.map((slot) => (
                <VStack key={slot.slotId} gap={2}>
                  <HStack gap={2} align="center">
                    <Text weight="bold">{slot.slotId}</Text>
                    {slot.kind ? <Badge label={slot.kind} /> : null}
                    {slot.required ? <Badge label="required" variant="warning" /> : null}
                    {slot.multiplicity ? <Badge label={slot.multiplicity} /> : null}
                  </HStack>
                  <List density="compact">
                    {slot.contributions.length === 0 ? (
                      <ListItem
                        label="No contributions"
                        description="Extensions will appear here."
                      />
                    ) : (
                      slot.contributions.map((c) => (
                        <ContributionRow
                          key={`${c.appId}/${c.extensionId}/${c.contributionId}`}
                          c={c}
                          csrfToken={csrfToken}
                          onChanged={() => detail.reload()}
                        />
                      ))
                    )}
                  </List>
                </VStack>
              ))}
            </VStack>
          </Card>

          <Card padding={4}>
            <VStack gap={2}>
              <Text weight="bold">Page implementations</Text>
              <Text color="secondary">
                Owner-selected alternate (current:{' '}
                {data.selected
                  ? `${data.selected.appId}/${data.selected.viewId}`
                  : 'provider default'}
                )
              </Text>
              <List density="compact">
                {data.implementations.map((impl) => (
                  <ListItem
                    key={`${impl.appId}/${impl.viewId}`}
                    label={`${impl.title} (${impl.appId}/${impl.viewId})`}
                    description={impl.compatible ? 'compatible' : (impl.reason ?? 'incompatible')}
                    endContent={
                      <Button
                        label="Select"
                        variant="secondary"
                        isDisabled={busy || !impl.compatible}
                        onClick={() => void selectImpl(impl.appId, impl.viewId)}
                      />
                    }
                  />
                ))}
              </List>
            </VStack>
          </Card>

          <Card padding={4}>
            <VStack gap={2}>
              <HStack gap={2} align="center" justify="between">
                <Text weight="bold">Composition preview</Text>
                <Button
                  label={busy ? 'Previewing…' : 'Preview'}
                  variant="secondary"
                  isDisabled={busy}
                  onClick={() => void runPreview()}
                />
              </HStack>
              <Text color="secondary">
                Mounts the selected page and active contributions; failing extensions are isolated.
              </Text>
              {previewText ? (
                <Text>
                  <pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{previewText}</pre>
                </Text>
              ) : null}
            </VStack>
          </Card>
        </>
      ) : null}
    </VStack>
  );
}

export function InterfacesView({ csrfToken }: { csrfToken: string }) {
  const catalog = useAsync(() => getInterfaces(), []);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const items: InterfaceCatalogItem[] = useMemo(
    () => catalog.data?.interfaces ?? [],
    [catalog.data],
  );

  if (catalog.error instanceof ApiError && catalog.error.status === 403) {
    return (
      <EmptyState
        title="Interfaces unavailable"
        description="You do not have permission to browse interfaces. Ask a workspace owner to grant workspace/interfaces:read."
      />
    );
  }

  if (selectedId) {
    return (
      <InterfaceDetail
        interfaceId={selectedId}
        csrfToken={csrfToken}
        onBack={() => setSelectedId(null)}
      />
    );
  }

  return (
    <VStack gap={4}>
      <HStack gap={2} align="center" justify="between">
        <Heading level={1}>Interfaces</Heading>
        <Button label="Refresh" variant="secondary" onClick={() => catalog.reload()} />
      </HStack>
      <Banner
        status="info"
        title="Extension composition"
        description="Catalog, slot inspector, extension toggles and preview. Owner mutations require workspace/interfaces:admin (owners via workspace/*)."
      />
      {catalog.error ? <ErrorBanner error={catalog.error} /> : null}
      {catalog.loading && !catalog.data ? (
        <HStack gap={2} align="center">
          <Spinner size="sm" />
          <Text>Loading interfaces…</Text>
        </HStack>
      ) : null}
      {!catalog.loading && items.length === 0 ? (
        <EmptyState
          title="No interfaces in the active release"
          description="Install an app that provides a surface-slot interface to populate this catalog."
        />
      ) : null}
      {items.length > 0 ? (
        <Card padding={4}>
          <List density="compact">
            {items.map((item) => (
              <ListItem
                key={item.interfaceId}
                label={`${item.interfaceId}@${item.version}`}
                description={`provider ${item.providerAppId} · slots ${item.surfaceSlots.join(', ')}`}
                onClick={() => setSelectedId(item.interfaceId)}
              />
            ))}
          </List>
        </Card>
      ) : null}
    </VStack>
  );
}
