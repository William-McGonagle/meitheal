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
import { ApiError, getAppInfo, getApps, type AppInventoryItem } from '../api';
import { useAsync } from '../use-async';

function ErrorBanner({ error }: { error: Error }) {
  return <Banner status="error" title="Something went wrong" description={error.message} />;
}

function AppDetail({ appId, onBack }: { appId: string; onBack: () => void }) {
  const detail = useAsync(() => getAppInfo(appId), [appId]);
  const app = detail.data?.app;
  return (
    <VStack gap={4}>
      <HStack gap={2} align="center" justify="between">
        <Heading level={1}>{app?.name ?? appId}</Heading>
        <Button label="Back" variant="secondary" onClick={onBack} />
      </HStack>
      {detail.error ? <ErrorBanner error={detail.error} /> : null}
      {!app && !detail.error ? (
        <HStack gap={2} align="center">
          <Spinner size="sm" />
          <Text>Loading…</Text>
        </HStack>
      ) : null}
      {app ? (
        <>
          <Banner
            status="info"
            title="Read-only"
            description="Use the CLI to install, upgrade, approve grants, or change configuration (platform app install / upgrade)."
          />
          <Card padding={4}>
            <VStack gap={2}>
              <Text weight="bold">Status</Text>
              <HStack gap={2} align="center">
                <Text>
                  {app.appId}@{app.version}
                </Text>
                <Badge label={app.status} />
              </HStack>
              <Text color="secondary">Artifact {app.artifactDigest}</Text>
            </VStack>
          </Card>
          <Card padding={4}>
            <VStack gap={2}>
              <Text weight="bold">Grants (requested vs approved)</Text>
              <Text color="secondary">
                Requested {app.grantsRequested.length} · approved {app.grantsApproved.length}
              </Text>
              <List density="compact">
                {app.grantsRequested.map((g) => {
                  const approved = app.grantsApproved.some(
                    (a) =>
                      a.resource === g.resource &&
                      g.operations.every((op) => a.operations.includes(op)),
                  );
                  return (
                    <ListItem
                      key={`${g.resource}:${g.operations.join('+')}`}
                      label={g.resource}
                      description={g.operations.join(', ')}
                      endContent={<Badge label={approved ? 'approved' : 'requested'} />}
                    />
                  );
                })}
              </List>
            </VStack>
          </Card>
          <Card padding={4}>
            <VStack gap={3}>
              <Text weight="bold">Configuration</Text>
              <Text color="secondary">
                Installation config form (values are set via CLI). Secrets are never shown in
                plaintext.
              </Text>
              {Object.keys(app.configuration).length === 0 ? (
                <Text color="secondary">No configuration keys.</Text>
              ) : (
                Object.entries(app.configuration).map(([key, value]) => {
                  const secret = typeof value !== 'string';
                  return (
                    <VStack key={key} gap={1}>
                      <HStack gap={2} align="center">
                        <Text weight="bold">{key}</Text>
                        <Badge label={secret ? 'secret' : 'value'} />
                      </HStack>
                      <Text color="secondary">
                        {secret
                          ? value.set
                            ? '•••••••• (set — local secret file or mock://local/…)'
                            : '(not set)'
                          : value}
                      </Text>
                    </VStack>
                  );
                })
              )}
            </VStack>
          </Card>
          <Card padding={4}>
            <VStack gap={2}>
              <Text weight="bold">Dependencies</Text>
              {app.dependencies.length === 0 ? (
                <Text color="secondary">None.</Text>
              ) : (
                <List density="compact">
                  {app.dependencies.map((d) => (
                    <ListItem
                      key={`${d.kind}:${d.id}:${d.version}`}
                      label={`${d.kind} ${d.id}@${d.version}`}
                      description={d.providerAppId ? `via ${d.providerAppId}` : undefined}
                    />
                  ))}
                </List>
              )}
            </VStack>
          </Card>
          <Card padding={4}>
            <VStack gap={2}>
              <Text weight="bold">Schema bindings</Text>
              {app.schemaBindings.length === 0 ? (
                <Text color="secondary">None.</Text>
              ) : (
                <List density="compact">
                  {app.schemaBindings.map((b) => (
                    <ListItem
                      key={`${b.schemaId}:${b.databaseAlias}`}
                      label={`${b.schemaId}@${b.version}`}
                      description={`database ${b.databaseAlias}`}
                    />
                  ))}
                </List>
              )}
            </VStack>
          </Card>
        </>
      ) : null}
    </VStack>
  );
}

export function AppsView() {
  const inventory = useAsync(getApps, []);
  const [selected, setSelected] = useState<string | null>(null);
  const apps: AppInventoryItem[] = inventory.data?.apps ?? [];
  const activeReleaseId = inventory.data?.activeReleaseId ?? null;

  const rows = useMemo(
    () =>
      apps.map((a) => ({
        id: a.appId,
        version: a.version,
        status: a.status,
        name: a.name,
      })),
    [apps],
  );

  if (inventory.error instanceof ApiError && inventory.error.status === 403) {
    return (
      <EmptyState
        title="Apps unavailable"
        description="You do not have permission to browse installed apps. Ask a workspace owner to grant workspace/apps:read."
      />
    );
  }

  if (selected) {
    return <AppDetail appId={selected} onBack={() => setSelected(null)} />;
  }

  return (
    <VStack gap={4}>
      <HStack gap={2} align="center" justify="between">
        <Heading level={1}>Apps</Heading>
        <Button label="Refresh" onClick={inventory.reload} />
      </HStack>
      {inventory.error ? <ErrorBanner error={inventory.error} /> : null}
      <Text color="secondary">
        Active release: {activeReleaseId ?? 'none'}. Install and approve grants with the CLI — this
        view is read-only.
      </Text>
      {inventory.data === undefined && !inventory.error ? (
        <HStack gap={2} align="center">
          <Spinner size="sm" />
          <Text>Loading…</Text>
        </HStack>
      ) : null}
      {rows.length === 0 && inventory.data ? (
        <EmptyState
          title="No apps installed"
          description="Run platform app install ./path/to/artifact from a terminal."
        />
      ) : null}
      {rows.length > 0 ? (
        <List density="compact">
          {rows.map((row) => (
            <ListItem
              key={row.id}
              label={row.name}
              description={`${row.id}@${row.version}`}
              endContent={<Badge label={row.status} />}
              onClick={() => setSelected(row.id)}
            />
          ))}
        </List>
      ) : null}
    </VStack>
  );
}
