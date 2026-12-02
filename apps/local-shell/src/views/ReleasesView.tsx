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
import { ApiError, getReleaseDiff, getReleases, type ReleaseSummary } from '../api';
import { formatDateTime } from '../format';
import { useAsync } from '../use-async';

function ErrorBanner({ error }: { error: Error }) {
  return <Banner status="error" title="Something went wrong" description={error.message} />;
}

export function ReleasesView() {
  const inventory = useAsync(getReleases, []);
  const releases: ReleaseSummary[] = inventory.data?.releases ?? [];
  const [fromId, setFromId] = useState<string | null>(null);
  const [toId, setToId] = useState<string | null>(null);
  const diff = useAsync(
    () => (fromId && toId ? getReleaseDiff(fromId, toId) : Promise.resolve(null)),
    [fromId, toId],
  );

  const ordered = useMemo(() => releases, [releases]);

  if (inventory.error instanceof ApiError && inventory.error.status === 403) {
    return (
      <EmptyState
        title="Releases unavailable"
        description="You do not have permission to browse releases. Ask a workspace owner to grant workspace/releases:read."
      />
    );
  }

  return (
    <VStack gap={4}>
      <HStack gap={2} align="center" justify="between">
        <Heading level={1}>Releases</Heading>
        <Button label="Refresh" onClick={inventory.reload} />
      </HStack>
      {inventory.error ? <ErrorBanner error={inventory.error} /> : null}
      <Banner
        status="info"
        title="Read-only"
        description="Plan and apply rollbacks with platform release plan|apply|rollback. The shell only shows history and diffs."
      />
      {inventory.data === undefined && !inventory.error ? (
        <HStack gap={2} align="center">
          <Spinner size="sm" />
          <Text>Loading…</Text>
        </HStack>
      ) : null}
      {ordered.length === 0 && inventory.data ? (
        <EmptyState
          title="No releases yet"
          description="Install an app to create the first release."
        />
      ) : null}
      {ordered.length > 0 ? (
        <List density="compact">
          {ordered.map((r) => (
            <ListItem
              key={r.releaseId}
              label={r.releaseId}
              description={`${formatDateTime(r.createdAt)} · ${r.digest.slice(0, 18)}… · ${
                r.apps.length === 0
                  ? 'No apps'
                  : r.apps.map((a) => `${a.appId}@${a.version}`).join(', ')
              }`}
              endContent={
                <HStack gap={2} align="center">
                  {r.active ? <Badge label="active" /> : null}
                  <Button label="From" variant="secondary" onClick={() => setFromId(r.releaseId)} />
                  <Button label="To" variant="secondary" onClick={() => setToId(r.releaseId)} />
                </HStack>
              }
            />
          ))}
        </List>
      ) : null}
      {fromId || toId ? (
        <Card padding={4}>
          <VStack gap={2}>
            <Text weight="bold">Release diff</Text>
            <Text color="secondary">
              From: {fromId ?? '—'} → To: {toId ?? '—'}
            </Text>
            {diff.error ? <ErrorBanner error={diff.error} /> : null}
            {diff.data?.diff ? (
              <>
                <Text>
                  Added:{' '}
                  {diff.data.diff.added.map((a) => `${a.appId}@${a.version}`).join(', ') || 'none'}
                </Text>
                <Text>
                  Removed:{' '}
                  {diff.data.diff.removed.map((a) => `${a.appId}@${a.version}`).join(', ') ||
                    'none'}
                </Text>
                <Text>
                  Upgraded:{' '}
                  {diff.data.diff.upgraded
                    .map((u) => `${u.appId} ${u.from.version}→${u.to.version}`)
                    .join(', ') || 'none'}
                </Text>
                <Text>
                  Unchanged:{' '}
                  {diff.data.diff.unchanged.map((a) => `${a.appId}@${a.version}`).join(', ') ||
                    'none'}
                </Text>
              </>
            ) : (
              <Text color="secondary">Choose From and To on two releases to compare.</Text>
            )}
          </VStack>
        </Card>
      ) : null}
    </VStack>
  );
}
